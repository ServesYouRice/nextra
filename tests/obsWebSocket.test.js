const test = require('node:test');
const assert = require('node:assert/strict');

const obsWebSocketModule = import('../src/lib/obsWebSocket.js');

function fakeObsWebSocket(onRequest) {
    return class FakeObsWebSocket {
        constructor(url) {
            this.url = url;
            this.closed = false;
            queueMicrotask(() => {
                this.onopen?.();
                this.onmessage?.({ data: JSON.stringify({ op: 0, d: { rpcVersion: 1 } }) });
            });
        }

        send(payload) {
            const message = JSON.parse(payload);
            if (message.op === 1) {
                queueMicrotask(() => {
                    this.onmessage?.({ data: JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }) });
                });
                return;
            }
            if (message.op === 6) onRequest(this, message.d);
        }

        close() {
            if (this.closed) return;
            this.closed = true;
            this.onclose?.({ code: 1000 });
        }

        respond(request, responseData = {}, requestStatus = { result: true }) {
            this.onmessage?.({
                data: JSON.stringify({
                    op: 7,
                    d: {
                        requestId: request.requestId,
                        requestType: request.requestType,
                        requestStatus,
                        responseData,
                    },
                }),
            });
        }
    };
}

// Gives a fake OBS the stream every setup now exercises: one that starts when
// asked and stops when asked. Everything else goes to `onRequest`. The stream's
// state is `status`: a test that wants to read it afterwards (a failed setup
// must leave OBS not streaming) passes an object it keeps a reference to.
function withStream(onRequest, status = { outputActive: false, outputReconnecting: false }) {
    return (ws, request) => {
        if (request.requestType === 'GetStreamStatus') {
            queueMicrotask(() => ws.respond(request, { ...status }));
            return;
        }
        if (request.requestType === 'StartStream' || request.requestType === 'StopStream') {
            status.outputActive = request.requestType === 'StartStream';
            status.outputReconnecting = false;
        }
        onRequest(ws, request);
    };
}

function connectionOptions(WebSocketImpl, overrides = {}) {
    return {
        WebSocketImpl,
        connectTimeoutMs: 100,
        requestTimeoutMs: 100,
        transactionTimeoutMs: 500,
        ...overrides,
    };
}

test('OBS requests are matched by ID when responses arrive out of order', async () => {
    const requests = [];
    const WebSocketImpl = fakeObsWebSocket((ws, request) => {
        requests.push(request);
        if (requests.length === 2) {
            queueMicrotask(() => {
                ws.respond(requests[1], { value: 'second' });
                ws.respond(requests[0], { value: 'first' });
            });
        }
    });
    const { withObsConnection } = await obsWebSocketModule;

    const result = await withObsConnection('', async (sendRequest, done) => {
        const [first, second] = await Promise.all([
            sendRequest('First'),
            sendRequest('Second'),
        ]);
        done({
            success: true,
            message: `${first.responseData.value}/${second.responseData.value}`,
        });
    }, connectionOptions(WebSocketImpl));

    assert.deepEqual(result, { success: true, message: 'first/second' });
});

test('OBS protocol-level request rejections are returned to the transaction', async () => {
    const WebSocketImpl = fakeObsWebSocket((ws, request) => {
        queueMicrotask(() => ws.respond(request, {}, { result: false, comment: 'denied' }));
    });
    const { withObsConnection } = await obsWebSocketModule;

    const result = await withObsConnection('', async (sendRequest, done) => {
        const response = await sendRequest('SetVideoSettings');
        done({
            success: response.requestStatus.result,
            message: response.requestStatus.comment,
        });
    }, connectionOptions(WebSocketImpl));

    assert.deepEqual(result, { success: false, message: 'denied' });
});

test('an OBS request gets its own deadline', async () => {
    const WebSocketImpl = fakeObsWebSocket(() => {});
    const { withObsConnection } = await obsWebSocketModule;

    const result = await withObsConnection('', async (sendRequest, done) => {
        await sendRequest('NeverResponds');
        done({ success: true, message: 'unexpected' });
    }, connectionOptions(WebSocketImpl, { requestTimeoutMs: 10 }));

    assert.equal(result.success, false);
    assert.match(result.message, /NeverResponds timed out after 10ms/);
});

test('disconnect rejects pending OBS requests and settles the transaction', async () => {
    const WebSocketImpl = fakeObsWebSocket((ws) => {
        queueMicrotask(() => ws.onclose?.({ code: 1006 }));
    });
    const { withObsConnection } = await obsWebSocketModule;

    const result = await withObsConnection('', async (sendRequest, done) => {
        await sendRequest('Disconnects');
        done({ success: true, message: 'unexpected' });
    }, connectionOptions(WebSocketImpl));

    assert.deepEqual(result, {
        success: false,
        message: 'OBS WebSocket disconnected before setup completed.',
    });
});

test('the complete OBS setup transaction has an overall deadline', async () => {
    const WebSocketImpl = fakeObsWebSocket(() => {});
    const { withObsConnection } = await obsWebSocketModule;

    const result = await withObsConnection('', () => new Promise(() => {}),
        connectionOptions(WebSocketImpl, { transactionTimeoutMs: 10 }));

    assert.deepEqual(result, {
        success: false,
        message: 'OBS setup timed out after 10ms.',
    });
});

test('a live OBS output is stopped before its settings are rewritten, without auto-start', async () => {
    const order = [];
    let outputActive = true;
    const WebSocketImpl = fakeObsWebSocket((ws, request) => {
        const { requestType } = request;
        if (requestType === 'GetStreamStatus') {
            queueMicrotask(() => ws.respond(request, { outputActive, outputReconnecting: false }));
            return;
        }
        if (requestType === 'StopStream') {
            outputActive = false;
            order.push('StopStream');
            queueMicrotask(() => ws.respond(request));
            return;
        }
        if (requestType === 'GetStreamServiceSettings') {
            queueMicrotask(() => ws.respond(request, {
                streamServiceType: 'rtmp_custom',
                streamServiceSettings: { server: 'rtmp://previous.example/live' },
            }));
            return;
        }
        if (requestType === 'StartStream') {
            outputActive = true;
            order.push('StartStream');
            queueMicrotask(() => ws.respond(request));
            return;
        }
        if (requestType === 'SetStreamServiceSettings' || requestType === 'SetVideoSettings') {
            order.push(requestType);
        }
        if (requestType === 'GetVideoSettings') {
            queueMicrotask(() => ws.respond(request, { outputWidth: 1920, outputHeight: 1080 }));
            return;
        }
        queueMicrotask(() => ws.respond(request));
    });
    const previousWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = WebSocketImpl;
    const { configureObsStream } = await obsWebSocketModule;

    try {
        const result = await configureObsStream({
            whipUrl: 'http://127.0.0.1:8889/whip/broadcast/ABC123',
            bearerToken: 'token',
            autoStart: false,
            videoSettings: { outputWidth: 1280, outputHeight: 720, fpsNumerator: 60, fpsDenominator: 1 },
        });

        assert.equal(result.success, true);
        assert.match(result.message, /previous stream stopped/);
        // The stale stream must be down before anything it depends on changes.
        assert.deepEqual(order, ['StopStream', 'SetStreamServiceSettings', 'SetVideoSettings']);
        // Without auto-start nothing may start the output, at any point.
        assert.equal(outputActive, false);
        assert.ok(!order.includes('StartStream'));
    } finally {
        globalThis.WebSocket = previousWebSocket;
    }
});

test('configuration is abandoned when a stale OBS stream refuses to stop', async () => {
    let serviceWritten = false;
    const WebSocketImpl = fakeObsWebSocket((ws, request) => {
        const { requestType } = request;
        if (requestType === 'GetStreamStatus') {
            queueMicrotask(() => ws.respond(request, { outputActive: true, outputReconnecting: false }));
            return;
        }
        if (requestType === 'StopStream') {
            queueMicrotask(() => ws.respond(request, {}, { result: false, comment: 'output busy' }));
            return;
        }
        if (requestType === 'SetStreamServiceSettings') serviceWritten = true;
        queueMicrotask(() => ws.respond(request));
    });
    const previousWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = WebSocketImpl;
    const { configureObsStream } = await obsWebSocketModule;

    try {
        const result = await configureObsStream({
            whipUrl: 'http://127.0.0.1:8889/whip/broadcast/ABC123',
            bearerToken: 'token',
            autoStart: false,
        });

        assert.equal(result.success, false);
        assert.match(result.message, /still streaming to a previous target.*output busy/);
        assert.equal(serviceWritten, false);
    } finally {
        globalThis.WebSocket = previousWebSocket;
    }
});

test('the OBS control channel writes the stop at once and stays open until OBS answers', async () => {
    const requests = [];
    let socketRef = null;
    const WebSocketImpl = fakeObsWebSocket((ws, request) => {
        socketRef = ws;
        requests.push(request);
    });
    const { openObsControlChannel } = await obsWebSocketModule;

    const channel = openObsControlChannel(connectionOptions(WebSocketImpl, { requestTimeoutMs: 20 }));
    assert.deepEqual(await channel.ready, { success: true, message: 'OBS control channel open.' });

    // The frame must be written in the same task, with no awaiting in between:
    // a page that is unloading gets no later chance.
    const stopped = channel.stopStream();
    assert.deepEqual(requests.map((request) => request.requestType), ['StopStream']);
    // OBS drops a request whose connection closes right behind it, so the
    // channel is still open, and the caller is told when OBS has answered.
    assert.equal(socketRef.closed, false);
    socketRef.respond(requests[0]);
    assert.equal(await stopped, true);
    assert.equal(socketRef.closed, false);

    // An answer that never comes is reported instead of waited for.
    assert.equal(await channel.stopStream(), false);

    channel.close();
    assert.equal(socketRef.closed, true);
    assert.equal(await channel.stopStream(), false);
});

test('the OBS control channel reports a connection that never identifies', async () => {
    const WebSocketImpl = class {
        constructor() {
            queueMicrotask(() => this.onclose?.({ code: 4009 }));
        }
        send() {}
        close() {}
    };
    const { openObsControlChannel } = await obsWebSocketModule;

    const channel = openObsControlChannel(connectionOptions(WebSocketImpl));
    const state = await channel.ready;

    assert.equal(state.success, false);
    assert.match(state.message, /authentication required/);
    assert.equal(await channel.stopStream(), false);
});

// A socket the test drives by hand, so that a handshake can arrive after the
// caller has already closed the channel. It records every frame written to it.
function manualObsWebSocket() {
    const sockets = [];
    class ManualObsWebSocket {
        constructor(url) {
            this.url = url;
            this.closed = false;
            this.sent = [];
            sockets.push(this);
        }

        send(payload) {
            this.sent.push(JSON.parse(payload));
        }

        close() {
            if (this.closed) return;
            this.closed = true;
            this.onclose?.({ code: 1000 });
        }

        receive(message) {
            this.onmessage?.({ data: JSON.stringify(message) });
        }
    }
    return { WebSocketImpl: ManualObsWebSocket, sockets };
}

const settleTasks = () => new Promise((resolve) => setTimeout(resolve, 20));

test('closing the OBS control channel while it is still connecting closes the socket for good', async () => {
    const { WebSocketImpl, sockets } = manualObsWebSocket();
    const { openObsControlChannel } = await obsWebSocketModule;
    const channel = openObsControlChannel(connectionOptions(WebSocketImpl));
    const [ws] = sockets;

    channel.close();

    assert.equal(ws.closed, true, 'close() has to end a socket that has not identified yet');
    const state = await channel.ready;
    assert.equal(state.success, false);
    assert.match(state.message, /closed before it opened/);

    // OBS's side of the handshake can still be on its way. It must not bring
    // the channel back to life.
    ws.receive({ op: 0, d: { rpcVersion: 1 } });
    ws.receive({ op: 2, d: { negotiatedRpcVersion: 1 } });
    await settleTasks();
    assert.deepEqual(ws.sent, []);
    assert.equal(await channel.stopStream(), false);
    assert.deepEqual(ws.sent, []);
});

test('closing the OBS control channel while it authenticates closes the socket and never identifies', async () => {
    const { WebSocketImpl, sockets } = manualObsWebSocket();
    const { openObsControlChannel } = await obsWebSocketModule;
    const channel = openObsControlChannel(connectionOptions(WebSocketImpl, { password: 'secret' }));
    const [ws] = sockets;

    // The password hash is still being computed when the channel is closed.
    ws.receive({ op: 0, d: { rpcVersion: 1, authentication: { challenge: 'c', salt: 's' } } });
    channel.close();
    assert.equal(ws.closed, true);
    await settleTasks();
    assert.deepEqual(ws.sent, [], 'the late identify must not be written to a closed socket');

    ws.receive({ op: 2, d: { negotiatedRpcVersion: 1 } });
    await settleTasks();
    assert.deepEqual(ws.sent, []);
    assert.equal(await channel.stopStream(), false);
    assert.deepEqual(ws.sent, []);
    assert.equal((await channel.ready).success, false);
});

test('closing the OBS control channel right behind Identified never runs the channel setup', async () => {
    const { WebSocketImpl, sockets } = manualObsWebSocket();
    const { openObsControlChannel } = await obsWebSocketModule;
    const channel = openObsControlChannel(connectionOptions(WebSocketImpl));
    const [ws] = sockets;
    ws.receive({ op: 0, d: { rpcVersion: 1 } });
    ws.sent.length = 0;

    // Identified is handled, and its callback is queued, before close() runs.
    ws.receive({ op: 2, d: { negotiatedRpcVersion: 1 } });
    channel.close();

    assert.equal(ws.closed, true);
    const state = await channel.ready;
    assert.equal(state.success, false);
    assert.equal(await channel.stopStream(), false);
    assert.deepEqual(ws.sent, []);
});

test('closing the OBS control channel twice, or after it opened, still settles ready once', async () => {
    const { WebSocketImpl, sockets } = manualObsWebSocket();
    const { openObsControlChannel } = await obsWebSocketModule;
    const channel = openObsControlChannel(connectionOptions(WebSocketImpl));
    const [ws] = sockets;
    ws.receive({ op: 0, d: { rpcVersion: 1 } });
    ws.receive({ op: 2, d: { negotiatedRpcVersion: 1 } });

    assert.deepEqual(await channel.ready, { success: true, message: 'OBS control channel open.' });
    channel.close();
    channel.close();

    assert.equal(ws.closed, true);
    assert.deepEqual(await channel.ready, { success: true, message: 'OBS control channel open.' });
    assert.equal(await channel.stopStream(), false);
});

test('OBS configuration rollback restores mutations in reverse order', async () => {
    const calls = [];
    const sendRequest = async (requestType, requestData) => {
        calls.push({ requestType, requestData });
        if (requestType === 'GetStreamServiceSettings') {
            return {
                requestStatus: { result: true },
                responseData: {
                    streamServiceType: 'rtmp_custom',
                    streamServiceSettings: { server: 'rtmp://previous.example/live' },
                },
            };
        }
        if (requestType === 'GetVideoSettings') {
            return {
                requestStatus: { result: true },
                responseData: { outputWidth: 1920, outputHeight: 1080 },
            };
        }
        return { requestStatus: { result: true } };
    };
    const { createObsConfigurationTransaction } = await obsWebSocketModule;
    const transaction = createObsConfigurationTransaction(sendRequest);

    await transaction.request('SetStreamServiceSettings', {
        streamServiceType: 'whip_custom',
        streamServiceSettings: { server: 'http://new.example/whip' },
    });
    await transaction.request('SetVideoSettings', { outputWidth: 1280, outputHeight: 720 });
    await transaction.request('StopStream');
    assert.deepEqual(await transaction.rollback(), []);

    assert.deepEqual(calls.slice(-3), [
        { requestType: 'StartStream', requestData: undefined },
        {
            requestType: 'SetVideoSettings',
            requestData: { outputWidth: 1920, outputHeight: 1080 },
        },
        {
            requestType: 'SetStreamServiceSettings',
            requestData: {
                streamServiceType: 'rtmp_custom',
                streamServiceSettings: { server: 'rtmp://previous.example/live' },
            },
        },
    ]);
});

test('OBS rollback reports a rejected restore and continues remaining steps', async () => {
    const restored = [];
    let mutationCount = 0;
    const sendRequest = async (requestType, requestData) => {
        if (requestType === 'GetProfileParameter') {
            return {
                requestStatus: { result: true },
                responseData: { parameterValue: `old-${requestData.parameterName}` },
            };
        }
        if (requestType === 'SetProfileParameter') {
            mutationCount += 1;
            if (mutationCount > 2) restored.push(requestData.parameterName);
            if (mutationCount === 3) {
                return { requestStatus: { result: false, comment: 'restore denied' } };
            }
        }
        return { requestStatus: { result: true } };
    };
    const { createObsConfigurationTransaction } = await obsWebSocketModule;
    const transaction = createObsConfigurationTransaction(sendRequest);

    await transaction.request('SetProfileParameter', {
        parameterCategory: 'Output', parameterName: 'Mode', parameterValue: 'Advanced',
    });
    await transaction.request('SetProfileParameter', {
        parameterCategory: 'AdvOut', parameterName: 'Encoder', parameterValue: 'obs_x264',
    });
    const failures = await transaction.rollback();

    assert.deepEqual(restored, ['Encoder', 'Mode']);
    assert.deepEqual(failures, ['SetProfileParameter: restore denied']);
});

test('a mutation whose response times out after dispatch is still rolled back', async () => {
    const received = [];
    let videoWrites = 0;
    const WebSocketImpl = fakeObsWebSocket((ws, request) => {
        received.push({ requestType: request.requestType, requestData: request.requestData });
        if (request.requestType === 'GetVideoSettings') {
            queueMicrotask(() => ws.respond(request, { outputWidth: 1920, outputHeight: 1080 }));
            return;
        }
        if (request.requestType === 'SetVideoSettings') {
            videoWrites += 1;
            // The first write is applied by OBS but its answer never arrives in
            // time; the restore that follows is answered normally.
            if (videoWrites === 1) return;
        }
        queueMicrotask(() => ws.respond(request));
    });
    const { withObsConnection, createObsConfigurationTransaction } = await obsWebSocketModule;
    let dispatchError = null;
    let failures = null;

    const result = await withObsConnection('', async (sendRequest, done) => {
        const transaction = createObsConfigurationTransaction(sendRequest);
        try {
            await transaction.request('SetVideoSettings', { outputWidth: 1280, outputHeight: 720 });
        } catch (error) {
            dispatchError = error;
        }
        failures = await transaction.rollback();
        done({ success: true, message: 'checked' });
    }, connectionOptions(WebSocketImpl, { requestTimeoutMs: 20 }));

    assert.equal(result.success, true);
    assert.match(dispatchError?.message ?? '', /SetVideoSettings timed out after 20ms/);
    assert.deepEqual(failures, []);
    assert.deepEqual(received.filter((r) => r.requestType === 'SetVideoSettings'), [
        { requestType: 'SetVideoSettings', requestData: { outputWidth: 1280, outputHeight: 720 } },
        { requestType: 'SetVideoSettings', requestData: { outputWidth: 1920, outputHeight: 1080 } },
    ]);
});

test('a mutation that throws after dispatch is journaled once', async () => {
    const calls = [];
    const sendRequest = async (requestType, requestData) => {
        calls.push({ requestType, requestData });
        if (requestType === 'GetStreamServiceSettings') {
            return {
                requestStatus: { result: true },
                responseData: { streamServiceType: 'rtmp_custom', streamServiceSettings: { server: 'rtmp://previous/live' } },
            };
        }
        if (requestType === 'SetStreamServiceSettings' && calls.filter((c) => c.requestType === requestType).length === 1) {
            throw new Error('OBS request SetStreamServiceSettings timed out after 5000ms.');
        }
        return { requestStatus: { result: true } };
    };
    const { createObsConfigurationTransaction } = await obsWebSocketModule;
    const transaction = createObsConfigurationTransaction(sendRequest);

    await assert.rejects(
        transaction.request('SetStreamServiceSettings', { streamServiceType: 'whip_custom' }),
        /timed out after 5000ms/,
    );
    assert.deepEqual(await transaction.rollback(), []);

    const writes = calls.filter((c) => c.requestType === 'SetStreamServiceSettings');
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[1].requestData, {
        streamServiceType: 'rtmp_custom',
        streamServiceSettings: { server: 'rtmp://previous/live' },
    });
});

test('a mutation OBS explicitly rejects is not journaled', async () => {
    const calls = [];
    const sendRequest = async (requestType, requestData) => {
        calls.push({ requestType, requestData });
        if (requestType === 'GetVideoSettings') {
            return { requestStatus: { result: true }, responseData: { outputWidth: 1920, outputHeight: 1080 } };
        }
        if (requestType === 'SetVideoSettings') {
            return { requestStatus: { result: false, comment: 'denied' } };
        }
        return { requestStatus: { result: true } };
    };
    const { createObsConfigurationTransaction } = await obsWebSocketModule;
    const transaction = createObsConfigurationTransaction(sendRequest);

    const response = await transaction.request('SetVideoSettings', { outputWidth: 1280, outputHeight: 720 });
    assert.equal(response.requestStatus.result, false);
    assert.deepEqual(await transaction.rollback(), []);
    assert.equal(calls.filter((c) => c.requestType === 'SetVideoSettings').length, 1);
});

test('a mutation that was never dispatched because its snapshot failed is not journaled', async () => {
    const calls = [];
    const sendRequest = async (requestType, requestData) => {
        calls.push({ requestType, requestData });
        if (requestType === 'GetVideoSettings') throw new Error('OBS request GetVideoSettings timed out after 5000ms.');
        return { requestStatus: { result: true } };
    };
    const { createObsConfigurationTransaction } = await obsWebSocketModule;
    const transaction = createObsConfigurationTransaction(sendRequest);

    await assert.rejects(transaction.request('SetVideoSettings', { outputWidth: 1280 }), /GetVideoSettings timed out/);
    assert.deepEqual(await transaction.rollback(), []);
    assert.deepEqual(calls.map((c) => c.requestType), ['GetVideoSettings']);
});

test('rolling back an unset profile parameter sends null so OBS deletes it', async () => {
    const received = [];
    const WebSocketImpl = fakeObsWebSocket((ws, request) => {
        received.push({ requestType: request.requestType, requestData: request.requestData });
        if (request.requestType === 'GetProfileParameter') {
            const { parameterName } = request.requestData;
            // OBS answers null for a parameter with no user value, and a string for one that has.
            const parameterValue = parameterName === 'Encoder' ? null : 'Full';
            queueMicrotask(() => ws.respond(request, { parameterValue, defaultParameterValue: 'default' }));
            return;
        }
        queueMicrotask(() => ws.respond(request));
    });
    const { withObsConnection, createObsConfigurationTransaction } = await obsWebSocketModule;
    let failures = null;

    const result = await withObsConnection('', async (sendRequest, done) => {
        const transaction = createObsConfigurationTransaction(sendRequest);
        await transaction.request('SetProfileParameter', {
            parameterCategory: 'AdvOut', parameterName: 'Encoder', parameterValue: 'obs_x264',
        });
        await transaction.request('SetProfileParameter', {
            parameterCategory: 'Video', parameterName: 'ColorRange', parameterValue: 'Partial',
        });
        failures = await transaction.rollback();
        done({ success: true, message: 'checked' });
    }, connectionOptions(WebSocketImpl));

    assert.equal(result.success, true);
    assert.deepEqual(failures, []);
    const restores = received.filter((r) => r.requestType === 'SetProfileParameter').slice(2);
    assert.deepEqual(restores, [
        {
            requestType: 'SetProfileParameter',
            requestData: { parameterCategory: 'Video', parameterName: 'ColorRange', parameterValue: 'Full' },
        },
        {
            requestType: 'SetProfileParameter',
            requestData: { parameterCategory: 'AdvOut', parameterName: 'Encoder', parameterValue: null },
        },
    ]);
});

// A clock a rollback can be timed against without waiting: every delay the
// transaction asks for is recorded and moves the clock forward by that much.
function fakeRollbackClock() {
    const clock = { time: 0, delays: [] };
    clock.now = () => clock.time;
    clock.delay = async (ms) => {
        clock.delays.push(ms);
        clock.time += ms;
    };
    return clock;
}

const idleStream = { outputActive: false, outputReconnecting: false };

// A request function for the rollback tests. It answers the reads a snapshot
// needs, records every request with the fake time it was sent at, and lets the
// test decide what GetStreamStatus says on its nth poll and how the nth StopStream answers.
function rollbackObs(clock, { status = () => idleStream, stopAnswer = () => null, slowRestoreMs = 0 } = {}) {
    const log = [];
    let polls = 0;
    let stops = 0;
    const sendRequest = async (requestType, requestData) => {
        log.push({ requestType, requestData, at: clock.time });
        switch (requestType) {
        case 'GetStreamStatus': {
            polls += 1;
            const answer = status(polls);
            if (answer instanceof Error) throw answer;
            if (answer === null) return { requestStatus: { result: false, comment: 'not ready' } };
            if (answer === undefined) return { requestStatus: { result: true } };
            return { requestStatus: { result: true }, responseData: answer };
        }
        case 'StopStream':
            stops += 1;
            return stopAnswer(stops) ?? { requestStatus: { result: true } };
        case 'GetStreamServiceSettings':
            return {
                requestStatus: { result: true },
                responseData: { streamServiceType: 'rtmp_custom', streamServiceSettings: { server: 'rtmp://previous/live' } },
            };
        case 'GetVideoSettings':
            return { requestStatus: { result: true }, responseData: { outputWidth: 1920, outputHeight: 1080 } };
        case 'GetProfileParameter':
            return { requestStatus: { result: true }, responseData: { parameterValue: 'old' } };
        case 'SetProfileParameter':
            // A restore that takes OBS a while, so time passes between two restores.
            if (requestData.parameterCategory === 'Output') clock.time += slowRestoreMs;
            return { requestStatus: { result: true } };
        default:
            return { requestStatus: { result: true } };
        }
    };
    return { sendRequest, log, requestTypes: (from) => log.slice(from).map((entry) => entry.requestType) };
}

// The order configureObsStream journals a setup that replaces a live stream and
// starts a new one: stop, write the service, write the video, start.
async function journalStreamReplacement(transaction) {
    await transaction.request('StopStream');
    await transaction.request('SetStreamServiceSettings', { streamServiceType: 'whip_custom' });
    await transaction.request('SetVideoSettings', { outputWidth: 1280, outputHeight: 720 });
    await transaction.request('StartStream');
}

test('a rollback waits until OBS reports the stream stopped before it restores anything', async () => {
    const clock = fakeRollbackClock();
    // OBS answers StopStream at once, but the output only finishes shutting down on the third poll.
    const obs = rollbackObs(clock, { status: (poll) => (poll < 3 ? { outputActive: true, outputReconnecting: false } : idleStream) });
    const { createObsConfigurationTransaction } = await obsWebSocketModule;
    const transaction = createObsConfigurationTransaction(obs.sendRequest, { delay: clock.delay, now: clock.now });
    await journalStreamReplacement(transaction);
    const forward = obs.log.length;

    assert.deepEqual(await transaction.rollback(), []);

    assert.deepEqual(obs.requestTypes(forward), [
        'StopStream',
        'GetStreamStatus',
        'GetStreamStatus',
        'GetStreamStatus',
        'SetVideoSettings',
        'SetStreamServiceSettings',
        'StartStream',
    ]);
});

test('a rollback sends nothing after a stop that stays active, and names every step it skipped', async () => {
    const stuck = [
        { outputActive: true, outputReconnecting: false },
        // A stream OBS is still retrying holds the encoder just like a live one.
        { outputActive: false, outputReconnecting: true },
    ];
    for (const stuckStatus of stuck) {
        const clock = fakeRollbackClock();
        const obs = rollbackObs(clock, { status: () => stuckStatus });
        const { createObsConfigurationTransaction } = await obsWebSocketModule;
        const transaction = createObsConfigurationTransaction(obs.sendRequest, {
            delay: clock.delay,
            now: clock.now,
            stopPollIntervalMs: 100,
            stopPollAttempts: 4,
        });
        await journalStreamReplacement(transaction);
        const forward = obs.log.length;

        const failures = await transaction.rollback();

        assert.deepEqual(obs.requestTypes(forward), ['StopStream', 'GetStreamStatus', 'GetStreamStatus', 'GetStreamStatus', 'GetStreamStatus']);
        assert.deepEqual(failures, [
            'StopStream: output still active after 400ms',
            'skipped SetVideoSettings',
            'skipped SetStreamServiceSettings',
            'skipped StartStream',
        ]);
        assert.deepEqual(clock.delays, [100, 100, 100, 100]);
    }
});

test('a rollback whose stream state cannot be read treats the stream as active and sends nothing more', async () => {
    const unreadable = {
        'a status request that throws': () => new Error('OBS request GetStreamStatus timed out after 5000ms.'),
        'a status request OBS rejects': () => null,
        'a status answer with no data': () => undefined,
        'a status answer with no outputActive': () => ({}),
    };
    for (const [name, status] of Object.entries(unreadable)) {
        const clock = fakeRollbackClock();
        const obs = rollbackObs(clock, { status });
        const { createObsConfigurationTransaction } = await obsWebSocketModule;
        const transaction = createObsConfigurationTransaction(obs.sendRequest, {
            delay: clock.delay,
            now: clock.now,
            stopPollIntervalMs: 100,
            stopPollAttempts: 3,
        });
        await journalStreamReplacement(transaction);
        const forward = obs.log.length;

        const failures = await transaction.rollback();

        assert.deepEqual(obs.requestTypes(forward), ['StopStream', 'GetStreamStatus', 'GetStreamStatus', 'GetStreamStatus'], name);
        assert.deepEqual(failures, [
            'StopStream: stream state unknown',
            'skipped SetVideoSettings',
            'skipped SetStreamServiceSettings',
            'skipped StartStream',
        ], name);
    }
});

test('a StopStream OBS rejects is not a failure once the stream is confirmed stopped, and the rollback goes on', async () => {
    const clock = fakeRollbackClock();
    // The rollback's stop (the second) is refused because the output was already down.
    const obs = rollbackObs(clock, {
        stopAnswer: (nth) => (nth === 2 ? { requestStatus: { result: false, comment: 'output not active' } } : null),
    });
    const { createObsConfigurationTransaction } = await obsWebSocketModule;
    const transaction = createObsConfigurationTransaction(obs.sendRequest, { delay: clock.delay, now: clock.now });
    await journalStreamReplacement(transaction);
    const forward = obs.log.length;

    assert.deepEqual(await transaction.rollback(), []);

    assert.deepEqual(obs.requestTypes(forward), [
        'StopStream',
        'GetStreamStatus',
        'SetVideoSettings',
        'SetStreamServiceSettings',
        'StartStream',
    ]);
});

test('a StopStream OBS rejects while the stream stays active is reported with the stop failure', async () => {
    const clock = fakeRollbackClock();
    const obs = rollbackObs(clock, {
        status: () => ({ outputActive: true, outputReconnecting: false }),
        stopAnswer: () => ({ requestStatus: { result: false, comment: 'output busy' } }),
    });
    const { createObsConfigurationTransaction } = await obsWebSocketModule;
    const transaction = createObsConfigurationTransaction(obs.sendRequest, {
        delay: clock.delay,
        now: clock.now,
        stopPollIntervalMs: 50,
        stopPollAttempts: 2,
    });
    await transaction.request('SetStreamServiceSettings', { streamServiceType: 'whip_custom' });
    await transaction.request('StartStream');

    const failures = await transaction.rollback();

    assert.deepEqual(failures, [
        'StopStream: output busy',
        'StopStream: output still active after 100ms',
        'skipped SetStreamServiceSettings',
    ]);
});

test('a rollback starts the stream again only after the video settle time has passed since the last video restore', async () => {
    const clock = fakeRollbackClock();
    // The Output restore takes 500 ms of the 1200, so only the rest is waited.
    const obs = rollbackObs(clock, { slowRestoreMs: 500 });
    const { createObsConfigurationTransaction } = await obsWebSocketModule;
    const transaction = createObsConfigurationTransaction(obs.sendRequest, {
        delay: clock.delay,
        now: clock.now,
        videoSettleMs: 1200,
    });
    await transaction.request('StopStream');
    await transaction.request('SetProfileParameter', { parameterCategory: 'Output', parameterName: 'Mode', parameterValue: 'Advanced' });
    await transaction.request('SetVideoSettings', { outputWidth: 1280, outputHeight: 720 });
    const forward = obs.log.length;

    assert.deepEqual(await transaction.rollback(), []);

    const rolled = obs.log.slice(forward);
    assert.deepEqual(rolled.map((entry) => entry.requestType), ['SetVideoSettings', 'SetProfileParameter', 'StartStream']);
    const videoRestoredAt = rolled[0].at;
    const startedAt = rolled[2].at;
    assert.ok(startedAt - videoRestoredAt >= 1200, `StartStream came ${startedAt - videoRestoredAt}ms after the video restore`);
    assert.deepEqual(clock.delays, [700]);
});

test('a video color restore counts for the settle time, and other restores and a missing video restore do not', async () => {
    const { createObsConfigurationTransaction } = await obsWebSocketModule;
    const cases = [
        { name: 'Video profile parameter', category: 'Video', parameterName: 'ColorRange', delays: [1200] },
        { name: 'Output profile parameter', category: 'Output', parameterName: 'Mode', delays: [] },
        { name: 'no restore at all', category: null, parameterName: null, delays: [] },
    ];
    for (const { name, category, parameterName, delays } of cases) {
        const clock = fakeRollbackClock();
        const obs = rollbackObs(clock);
        const transaction = createObsConfigurationTransaction(obs.sendRequest, { delay: clock.delay, now: clock.now });
        await transaction.request('StopStream');
        if (category) {
            await transaction.request('SetProfileParameter', { parameterCategory: category, parameterName, parameterValue: 'new' });
        }
        const forward = obs.log.length;

        assert.deepEqual(await transaction.rollback(), [], name);

        assert.deepEqual(clock.delays, delays, name);
        assert.equal(obs.requestTypes(forward).at(-1), 'StartStream', name);
    }
});

test('a start that timed out may have been applied, so the rollback stops it and checks before it restores', async () => {
    const clock = fakeRollbackClock();
    const obs = rollbackObs(clock);
    const inner = obs.sendRequest;
    const sendRequest = async (requestType, requestData) => {
        const response = await inner(requestType, requestData);
        if (requestType === 'StartStream') throw new Error('OBS request StartStream timed out after 5000ms.');
        return response;
    };
    const { createObsConfigurationTransaction } = await obsWebSocketModule;
    const transaction = createObsConfigurationTransaction(sendRequest, { delay: clock.delay, now: clock.now });
    await transaction.request('SetStreamServiceSettings', { streamServiceType: 'whip_custom' });
    await assert.rejects(transaction.request('StartStream'), /StartStream timed out/);
    const forward = obs.log.length;

    assert.deepEqual(await transaction.rollback(), []);

    assert.deepEqual(obs.requestTypes(forward), ['StopStream', 'GetStreamStatus', 'SetStreamServiceSettings']);
});

test('a stop that timed out is not journaled, so a rollback does not report a start OBS would refuse', async () => {
    const clock = fakeRollbackClock();
    const obs = rollbackObs(clock);
    const inner = obs.sendRequest;
    const sendRequest = async (requestType, requestData) => {
        const response = await inner(requestType, requestData);
        if (requestType === 'StopStream') throw new Error('OBS request StopStream timed out after 5000ms.');
        return response;
    };
    const { createObsConfigurationTransaction } = await obsWebSocketModule;
    const transaction = createObsConfigurationTransaction(sendRequest, { delay: clock.delay, now: clock.now });
    await assert.rejects(transaction.request('StopStream'), /StopStream timed out/);
    const forward = obs.log.length;

    assert.deepEqual(await transaction.rollback(), []);

    assert.deepEqual(obs.requestTypes(forward), []);
});

test('a stop held for a stream started outside the transaction is rolled back only while it is held', async () => {
    const { createObsConfigurationTransaction } = await obsWebSocketModule;

    // Held: the rollback stops the stream and sees it idle before it restores.
    const heldClock = fakeRollbackClock();
    const held = rollbackObs(heldClock);
    const holding = createObsConfigurationTransaction(held.sendRequest, { delay: heldClock.delay, now: heldClock.now });
    await holding.request('SetStreamServiceSettings', { streamServiceType: 'whip_custom' });
    holding.hold({ requestType: 'StopStream' });
    const heldForward = held.log.length;
    assert.deepEqual(await holding.rollback(), []);
    assert.deepEqual(held.requestTypes(heldForward), ['StopStream', 'GetStreamStatus', 'SetStreamServiceSettings']);
    // Nothing more is started outside a transaction that has ended.
    assert.throws(() => holding.hold({ requestType: 'StopStream' }), /already complete/);

    // Released: the stream was stopped and confirmed idle, so there is nothing to undo.
    const releasedClock = fakeRollbackClock();
    const released = rollbackObs(releasedClock);
    const releasing = createObsConfigurationTransaction(released.sendRequest, { delay: releasedClock.delay, now: releasedClock.now });
    await releasing.request('SetStreamServiceSettings', { streamServiceType: 'whip_custom' });
    releasing.hold({ requestType: 'StopStream' })();
    const releasedForward = released.log.length;
    assert.deepEqual(await releasing.rollback(), []);
    assert.deepEqual(released.requestTypes(releasedForward), ['SetStreamServiceSettings']);
});

test('registerUndo journals a step that is not an OBS request and undoes it in reverse order (VAL-118)', async () => {
    const clock = fakeRollbackClock();
    const obs = rollbackObs(clock);
    const { createObsConfigurationTransaction } = await obsWebSocketModule;
    const transaction = createObsConfigurationTransaction(obs.sendRequest, { delay: clock.delay, now: clock.now });
    await transaction.request('SetStreamServiceSettings', { streamServiceType: 'whip_custom' });
    transaction.registerUndo('encoder settings file', async () => {
        obs.log.push({ requestType: 'file restored', at: clock.time });
    });
    await transaction.request('SetVideoSettings', { outputWidth: 1280, outputHeight: 720 });
    const forward = obs.log.length;

    assert.deepEqual(await transaction.rollback(), []);

    // Newest first, whatever kind of step: the video, then the file, then the service.
    assert.deepEqual(obs.requestTypes(forward), ['SetVideoSettings', 'file restored', 'SetStreamServiceSettings']);
});

test('a registered undo that fails is named in the rollback failures, and the other steps still run (VAL-118)', async () => {
    const clock = fakeRollbackClock();
    const obs = rollbackObs(clock);
    const { createObsConfigurationTransaction } = await obsWebSocketModule;
    const transaction = createObsConfigurationTransaction(obs.sendRequest, { delay: clock.delay, now: clock.now });
    await transaction.request('SetStreamServiceSettings', { streamServiceType: 'whip_custom' });
    transaction.registerUndo('encoder settings file', async () => { throw new Error('disk full'); });
    transaction.registerUndo('another file', () => { throw 'plain text'; });
    await transaction.request('SetVideoSettings', { outputWidth: 1280, outputHeight: 720 });
    const forward = obs.log.length;

    const failures = await transaction.rollback();

    assert.deepEqual(failures, ['another file: plain text', 'encoder settings file: disk full']);
    assert.deepEqual(obs.requestTypes(forward), ['SetVideoSettings', 'SetStreamServiceSettings']);
});

test('a registered undo is dropped when it is released or the transaction commits, and cannot be added once it ended (VAL-118)', async () => {
    const { createObsConfigurationTransaction } = await obsWebSocketModule;
    const undone = [];

    const released = createObsConfigurationTransaction(rollbackObs(fakeRollbackClock()).sendRequest);
    released.registerUndo('released', async () => { undone.push('released'); })();
    released.registerUndo('kept', async () => { undone.push('kept'); });
    assert.deepEqual(await released.rollback(), []);
    assert.deepEqual(undone, ['kept']);
    assert.throws(() => released.registerUndo('late', async () => { undone.push('late'); }), /already complete/);

    const committed = createObsConfigurationTransaction(rollbackObs(fakeRollbackClock()).sendRequest);
    committed.registerUndo('committed', async () => { undone.push('committed'); });
    committed.commit();
    assert.deepEqual(await committed.rollback(), []);
    assert.throws(() => committed.registerUndo('late', async () => { undone.push('late'); }), /already complete/);
    assert.deepEqual(undone, ['kept']);
});

test('a registered undo still runs after the rollback could not confirm the stream stopped, while OBS requests are skipped (VAL-118)', async () => {
    // The stop gate protects OBS from changes under a live output; a file is no
    // OBS request, so leaving it changed gains nothing.
    const clock = fakeRollbackClock();
    const obs = rollbackObs(clock, { status: () => ({ outputActive: true, outputReconnecting: false }) });
    const { createObsConfigurationTransaction } = await obsWebSocketModule;
    const transaction = createObsConfigurationTransaction(obs.sendRequest, {
        delay: clock.delay,
        now: clock.now,
        stopPollIntervalMs: 100,
        stopPollAttempts: 2,
    });
    await transaction.request('StopStream');
    await transaction.request('SetStreamServiceSettings', { streamServiceType: 'whip_custom' });
    transaction.registerUndo('encoder settings file', async () => {
        obs.log.push({ requestType: 'file restored', at: clock.time });
    });
    transaction.registerUndo('stuck file', async () => { throw new Error('read-only'); });
    await transaction.request('SetVideoSettings', { outputWidth: 1280, outputHeight: 720 });
    await transaction.request('StartStream');
    const forward = obs.log.length;

    const failures = await transaction.rollback();

    assert.deepEqual(obs.requestTypes(forward), ['StopStream', 'GetStreamStatus', 'GetStreamStatus', 'file restored']);
    assert.deepEqual(failures, [
        'StopStream: output still active after 200ms',
        'skipped SetVideoSettings',
        'stuck file: read-only',
        'skipped SetStreamServiceSettings',
        'skipped StartStream',
    ]);
});

test('a setup whose stream cannot be confirmed stopped says its rollback is incomplete and restores nothing', async () => {
    // OBS is live when the setup begins and stops when asked. The new stream
    // starts and is then reported stopped, which fails the setup. The rollback's
    // stop is acknowledged, but the output stays active.
    const requests = [];
    let stops = 0;
    const WebSocketImpl = fakeObsWebSocket((ws, request) => {
        const { requestType } = request;
        requests.push(requestType);
        if (requestType === 'StopStream') stops += 1;
        if (requestType === 'GetStreamStatus') {
            const outputActive = stops === 0 || stops >= 2;
            queueMicrotask(() => ws.respond(request, { outputActive, outputReconnecting: false }));
            return;
        }
        if (requestType === 'GetStreamServiceSettings') {
            queueMicrotask(() => ws.respond(request, {
                streamServiceType: 'rtmp_custom',
                streamServiceSettings: { server: 'rtmp://previous.example/live' },
            }));
            return;
        }
        queueMicrotask(() => ws.respond(request));
    });
    const previousWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = WebSocketImpl;
    const { configureObsStream } = await obsWebSocketModule;

    try {
        const result = await configureObsStream({
            whipUrl: 'http://127.0.0.1:8889/whip/room',
            bearerToken: 'token',
            autoStart: true,
            transactionOptions: { stopPollIntervalMs: 1, stopPollAttempts: 3 },
        });

        assert.equal(result.success, false);
        assert.match(result.message, /streaming stopped immediately/);
        assert.match(result.message, /Rollback incomplete: StopStream: output still active after 3ms; skipped SetStreamServiceSettings; skipped StartStream/);
        // After the rollback's own StopStream (the second) only status polls may follow.
        const secondStop = requests.indexOf('StopStream', requests.indexOf('StopStream') + 1);
        assert.notEqual(secondStop, -1);
        assert.deepEqual(requests.slice(secondStop + 1), ['GetStreamStatus', 'GetStreamStatus', 'GetStreamStatus']);
    } finally {
        globalThis.WebSocket = previousWebSocket;
    }
});

// A fake OBS for the setup-deadline tests. Every request is logged as it
// arrives ('SetStreamServiceSettings' with the service type it writes) and the
// socket logs 'close', so the order of the two can be asserted. An idle stream
// is answered; `onServiceWrite(ws, request, count)` is called for each service
// write, and the write is answered unless it returns 'stall'.
function deadlineObs(onServiceWrite = () => {}) {
    const log = [];
    const status = { outputActive: false, outputReconnecting: false };
    let serviceWrites = 0;
    const Base = fakeObsWebSocket((ws, request) => {
        const { requestType, requestData } = request;
        log.push(requestType === 'SetStreamServiceSettings' ? `${requestType}:${requestData.streamServiceType}` : requestType);
        if (requestType === 'GetStreamStatus') {
            queueMicrotask(() => ws.respond(request, { ...status }));
            return;
        }
        if (requestType === 'StartStream' || requestType === 'StopStream') {
            status.outputActive = requestType === 'StartStream';
        }
        if (requestType === 'GetStreamServiceSettings') {
            queueMicrotask(() => ws.respond(request, {
                streamServiceType: 'rtmp_custom',
                streamServiceSettings: { server: 'rtmp://previous.example/live' },
            }));
            return;
        }
        if (requestType === 'SetStreamServiceSettings') {
            serviceWrites += 1;
            if (onServiceWrite(ws, request, serviceWrites) === 'stall') return;
        }
        queueMicrotask(() => ws.respond(request));
    });
    class DeadlineObsSocket extends Base {
        close() {
            if (!this.closed) log.push('close');
            super.close();
        }
    }
    return { WebSocketImpl: DeadlineObsSocket, log };
}

const deadlineSetup = {
    whipUrl: 'http://127.0.0.1:8889/whip/room',
    bearerToken: 'token',
};

test('a setup that runs out of time rolls back over the open connection before it closes', async () => {
    // OBS never answers the first service write, so the setup is stuck in it
    // when the deadline passes. OBS may well have applied it.
    const obs = deadlineObs((ws, request, count) => (count === 1 ? 'stall' : undefined));
    const { configureObsStream } = await obsWebSocketModule;

    const result = await configureObsStream({
        ...deadlineSetup,
        connectionOptions: connectionOptions(obs.WebSocketImpl, {
            requestTimeoutMs: 5000,
            transactionTimeoutMs: 50,
        }),
    });

    assert.deepEqual(obs.log, [
        'GetStreamStatus',
        'GetStreamServiceSettings',
        'SetStreamServiceSettings:whip_custom',
        'SetStreamServiceSettings:rtmp_custom',
        'close',
    ]);
    assert.deepEqual(result, {
        success: false,
        message: 'OBS setup timed out after 50ms. OBS settings were restored.',
    });
});

test('a rollback that fails at the deadline is reported next to the timeout', async () => {
    const obs = deadlineObs((ws, request, count) => {
        if (count === 1) return 'stall';
        ws.respond(request, {}, { result: false, comment: 'restore denied' });
        return 'stall';
    });
    const { configureObsStream } = await obsWebSocketModule;

    const result = await configureObsStream({
        ...deadlineSetup,
        connectionOptions: connectionOptions(obs.WebSocketImpl, {
            requestTimeoutMs: 5000,
            transactionTimeoutMs: 50,
        }),
    });

    assert.equal(result.success, false);
    assert.match(result.message, /^OBS setup timed out after 50ms\./);
    assert.match(result.message, /Rollback incomplete: SetStreamServiceSettings: restore denied/);
    assert.doesNotMatch(result.message, /were restored/);
});

test('a rollback that never finishes cannot hold the setup past its hard cap', async () => {
    // The restore is never answered and its own request deadline is far away.
    const obs = deadlineObs((ws, request, count) => (count <= 2 ? 'stall' : undefined));
    const { configureObsStream } = await obsWebSocketModule;
    const startedAt = Date.now();

    const result = await configureObsStream({
        ...deadlineSetup,
        connectionOptions: connectionOptions(obs.WebSocketImpl, {
            requestTimeoutMs: 10000,
            transactionTimeoutMs: 50,
            deadlineGraceMs: 80,
        }),
    });

    assert.ok(Date.now() - startedAt < 5000, 'settled by the hard cap, not by the request deadline');
    assert.deepEqual(obs.log.slice(-2), ['SetStreamServiceSettings:rtmp_custom', 'close']);
    assert.equal(result.success, false);
    assert.match(result.message, /^OBS setup timed out after 50ms\./);
    assert.match(result.message, /Rollback incomplete: .*80ms/);
});

test('a rollback already under way when the deadline passes is not cut off', async () => {
    // The setup fails by itself (OBS has no AV1 encoder) and the restore is
    // answered after the deadline. The result stays the failure it was. The
    // restore is the third service write, after the encoder-reset probe and
    // the room.
    const obs = deadlineObs((ws, request, count) => {
        if (count !== 3) return undefined;
        setTimeout(() => ws.respond(request), 700);
        return 'stall';
    });
    const { configureObsStream } = await obsWebSocketModule;

    const result = await configureObsStream({
        ...deadlineSetup,
        encoderSettings: { videoCodec: 'av1', obsEncoderIds: [] },
        connectionOptions: connectionOptions(obs.WebSocketImpl, {
            requestTimeoutMs: 5000,
            transactionTimeoutMs: 600,
            deadlineGraceMs: 3000,
        }),
    });

    assert.equal(result.success, false);
    assert.match(result.message, /No AV1 OBS encoders/);
    assert.match(result.message, /settings were restored.*use H\.264/i);
    assert.doesNotMatch(result.message, /timed out/);
    assert.equal(obs.log.at(-1), 'close');
});

test('setup work still running when the deadline passes sends nothing while the rollback runs', async () => {
    // The short test stream that clears a stale encoder is between two polls
    // when the deadline passes, and the restore is slower than its next poll.
    const obs = deadlineObs((ws, request, count) => {
        if (count !== 2) return undefined;
        setTimeout(() => ws.respond(request), 250);
        return 'stall';
    });
    const { configureObsStream } = await obsWebSocketModule;

    const result = await configureObsStream({
        ...deadlineSetup,
        connectionOptions: connectionOptions(obs.WebSocketImpl, {
            requestTimeoutMs: 5000,
            transactionTimeoutMs: 150,
            deadlineGraceMs: 3000,
        }),
    });

    assert.deepEqual(obs.log, [
        'GetStreamStatus',
        'GetStreamServiceSettings',
        'SetStreamServiceSettings:whip_custom',
        'StartStream',
        'GetStreamStatus',
        'StopStream',
        // The test stream's stop was answered but not yet seen idle, so the
        // rollback stops it and confirms that before it restores the service.
        'StopStream',
        'GetStreamStatus',
        'SetStreamServiceSettings:rtmp_custom',
        'close',
    ]);
    assert.match(result.message, /^OBS setup timed out after 150ms\. OBS settings were restored\.$/);
});

test('a deadline that passes while the test stream runs stops it before the rollback restores anything (VAL-116)', async () => {
    // The deadline falls between the test stream's start and its first poll.
    const obs = deadlineObs();
    const { configureObsStream } = await obsWebSocketModule;

    const result = await configureObsStream({
        ...deadlineSetup,
        transactionOptions: { stopPollIntervalMs: 1, stopPollAttempts: 3 },
        connectionOptions: connectionOptions(obs.WebSocketImpl, {
            requestTimeoutMs: 5000,
            transactionTimeoutMs: 50,
            deadlineGraceMs: 3000,
        }),
    });

    assert.deepEqual(obs.log, [
        'GetStreamStatus',
        'GetStreamServiceSettings',
        'SetStreamServiceSettings:whip_custom',
        'StartStream',
        'StopStream',
        'GetStreamStatus',
        'SetStreamServiceSettings:rtmp_custom',
        'close',
    ]);
    assert.deepEqual(result, {
        success: false,
        message: 'OBS setup timed out after 50ms. OBS settings were restored.',
    });
});

test('a mutation still unanswered when the rollback begins is rolled back', async () => {
    const calls = [];
    let answerLate = null;
    const sendRequest = (requestType, requestData) => {
        calls.push({ requestType, requestData });
        if (requestType === 'GetVideoSettings') {
            return Promise.resolve({ requestStatus: { result: true }, responseData: { outputWidth: 1920, outputHeight: 1080 } });
        }
        if (requestType === 'SetVideoSettings' && calls.filter((c) => c.requestType === requestType).length === 1) {
            return new Promise((resolve) => { answerLate = resolve; });
        }
        return Promise.resolve({ requestStatus: { result: true } });
    };
    const { createObsConfigurationTransaction } = await obsWebSocketModule;
    const transaction = createObsConfigurationTransaction(sendRequest);

    const stalled = transaction.request('SetVideoSettings', { outputWidth: 1280, outputHeight: 720 });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(await transaction.rollback(), []);
    // The answer that arrives afterwards changes nothing.
    answerLate({ requestStatus: { result: true } });
    await stalled;

    assert.deepEqual(calls.filter((c) => c.requestType === 'SetVideoSettings'), [
        { requestType: 'SetVideoSettings', requestData: { outputWidth: 1280, outputHeight: 720 } },
        { requestType: 'SetVideoSettings', requestData: { outputWidth: 1920, outputHeight: 1080 } },
    ]);
    assert.deepEqual(await transaction.rollback(), []);
    assert.equal(calls.filter((c) => c.requestType === 'SetVideoSettings').length, 2);
});

test('a mutation whose snapshot is still being read when the rollback begins is never sent', async () => {
    const calls = [];
    let answerSnapshot = null;
    const sendRequest = (requestType, requestData) => {
        calls.push({ requestType, requestData });
        if (requestType === 'GetVideoSettings') {
            return new Promise((resolve) => {
                answerSnapshot = () => resolve({ requestStatus: { result: true }, responseData: { outputWidth: 1920 } });
            });
        }
        return Promise.resolve({ requestStatus: { result: true } });
    };
    const { createObsConfigurationTransaction } = await obsWebSocketModule;
    const transaction = createObsConfigurationTransaction(sendRequest);

    const late = transaction.request('SetVideoSettings', { outputWidth: 1280 });
    const rejected = assert.rejects(late, /already complete/);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(await transaction.rollback(), []);
    answerSnapshot();
    await rejected;

    assert.deepEqual(calls.map((c) => c.requestType), ['GetVideoSettings']);
});

test('configureObsStream restores the previous service after a later validation failure', async () => {
    const serviceWrites = [];
    const status = { outputActive: false, outputReconnecting: false };
    const WebSocketImpl = fakeObsWebSocket(withStream((ws, request) => {
        if (request.requestType === 'GetStreamServiceSettings') {
            queueMicrotask(() => ws.respond(request, {
                streamServiceType: 'rtmp_custom',
                streamServiceSettings: {
                    server: 'rtmp://previous.example/live',
                    key: 'previous-key',
                },
            }));
            return;
        }
        if (request.requestType === 'SetStreamServiceSettings') {
            serviceWrites.push(request.requestData);
        }
        queueMicrotask(() => ws.respond(request));
    }, status));
    const previousWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = WebSocketImpl;
    const { configureObsStream } = await obsWebSocketModule;

    try {
        const result = await configureObsStream({
            whipUrl: 'http://127.0.0.1:8889/whip/room',
            bearerToken: 'new-token',
            encoderSettings: { videoCodec: 'av1', obsEncoderIds: [] },
        });

        assert.equal(result.success, false);
        // The encoder-reset test stream ran and was stopped, and the rollback
        // started nothing.
        assert.equal(status.outputActive, false);
        assert.equal(status.outputReconnecting, false);
        assert.match(result.message, /No AV1 OBS encoders/);
        assert.match(result.message, /settings were restored.*use H\.264/i);
        assert.deepEqual(serviceWrites, [
            // The encoder-reset test stream's probe, then the room.
            {
                streamServiceType: 'whip_custom',
                streamServiceSettings: {
                    server: 'http://127.0.0.1:8889/whip/room/probe',
                    bearer_token: 'new-token',
                },
            },
            {
                streamServiceType: 'whip_custom',
                streamServiceSettings: {
                    server: 'http://127.0.0.1:8889/whip/room',
                    bearer_token: 'new-token',
                },
            },
            {
                streamServiceType: 'rtmp_custom',
                streamServiceSettings: {
                    server: 'rtmp://previous.example/live',
                    key: 'previous-key',
                },
            },
        ]);
    } finally {
        globalThis.WebSocket = previousWebSocket;
    }
});

test('configureObsStream accepts the first AV1 encoder OBS can set and verify', async () => {
    const profile = new Map([
        ['Output/Mode', 'Simple'],
        ['AdvOut/Encoder', 'obs_x264'],
    ]);
    const encoderWrites = [];
    const WebSocketImpl = fakeObsWebSocket(withStream((ws, request) => {
        const { requestType, requestData = {} } = request;
        const key = `${requestData.parameterCategory}/${requestData.parameterName}`;
        if (requestType === 'GetStreamServiceSettings') {
            queueMicrotask(() => ws.respond(request, {
                streamServiceType: 'rtmp_custom',
                streamServiceSettings: { server: 'rtmp://previous.example/live' },
            }));
            return;
        }
        if (requestType === 'GetProfileParameter') {
            queueMicrotask(() => ws.respond(request, { parameterValue: profile.get(key) || '' }));
            return;
        }
        if (requestType === 'SetProfileParameter') {
            if (key === 'AdvOut/Encoder') encoderWrites.push(requestData.parameterValue);
            // Simulate a missing NVENC plugin: OBS accepts the write request but
            // read-back keeps the previous value. The AMF candidate verifies.
            if (requestData.parameterValue !== 'obs_nvenc_av1_tex') {
                profile.set(key, requestData.parameterValue);
            }
            queueMicrotask(() => ws.respond(request));
            return;
        }
        if (requestType === 'GetOutputList') {
            queueMicrotask(() => ws.respond(request, { outputs: [] }));
            return;
        }
        if (requestType === 'GetOutputSettings') {
            queueMicrotask(() => ws.respond(request, {}, { result: false, comment: 'not found' }));
            return;
        }
        queueMicrotask(() => ws.respond(request));
    }));
    const previousWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = WebSocketImpl;
    const { configureObsStream } = await obsWebSocketModule;

    try {
        const result = await configureObsStream({
            whipUrl: 'http://127.0.0.1:8889/whip/room',
            bearerToken: 'new-token',
            encoderSettings: {
                videoCodec: 'av1',
                obsEncoderIds: ['obs_nvenc_av1_tex', 'av1_texture_amf'],
                bitrateKbps: 12_000,
            },
        });

        assert.equal(result.success, true);
        assert.match(result.message, /AV1 AMF/);
        assert.deepEqual(encoderWrites, ['obs_nvenc_av1_tex', 'av1_texture_amf']);
        assert.equal(profile.get('AdvOut/Encoder'), 'av1_texture_amf');
    } finally {
        globalThis.WebSocket = previousWebSocket;
    }
});

test('rejected AV1 encoder candidates roll back to the prior H.264 route', async () => {
    let streamService = {
        streamServiceType: 'rtmp_custom',
        streamServiceSettings: { server: 'rtmp://previous.example/live' },
    };
    const profile = new Map([
        ['Output/Mode', 'Simple'],
        ['AdvOut/Encoder', 'obs_x264'],
    ]);
    const status = { outputActive: false, outputReconnecting: false };
    const WebSocketImpl = fakeObsWebSocket(withStream((ws, request) => {
        const { requestType, requestData = {} } = request;
        const key = `${requestData.parameterCategory}/${requestData.parameterName}`;
        if (requestType === 'GetStreamServiceSettings') {
            queueMicrotask(() => ws.respond(request, streamService));
            return;
        }
        if (requestType === 'SetStreamServiceSettings') {
            streamService = requestData;
            queueMicrotask(() => ws.respond(request));
            return;
        }
        if (requestType === 'GetProfileParameter') {
            queueMicrotask(() => ws.respond(request, { parameterValue: profile.get(key) || '' }));
            return;
        }
        if (requestType === 'SetProfileParameter') {
            if (key === 'AdvOut/Encoder' && requestData.parameterValue !== 'obs_x264') {
                queueMicrotask(() => ws.respond(request, {}, { result: false, comment: 'encoder plugin unavailable' }));
                return;
            }
            profile.set(key, requestData.parameterValue);
            queueMicrotask(() => ws.respond(request));
            return;
        }
        queueMicrotask(() => ws.respond(request));
    }, status));
    const previousWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = WebSocketImpl;
    const { configureObsStream } = await obsWebSocketModule;

    try {
        const result = await configureObsStream({
            whipUrl: 'http://127.0.0.1:8889/whip/room',
            bearerToken: 'new-token',
            encoderSettings: {
                videoCodec: 'av1',
                obsEncoderIds: ['obs_nvenc_av1_tex', 'av1_texture_amf'],
            },
        });

        assert.equal(result.success, false);
        // The encoder-reset test stream ran and was stopped, and the rollback
        // started nothing.
        assert.equal(status.outputActive, false);
        assert.equal(status.outputReconnecting, false);
        assert.match(result.message, /Tried: AV1 NVENC, AV1 AMF/);
        assert.match(result.message, /settings were restored.*use H\.264/i);
        assert.deepEqual(streamService, {
            streamServiceType: 'rtmp_custom',
            streamServiceSettings: { server: 'rtmp://previous.example/live' },
        });
        assert.equal(profile.get('Output/Mode'), 'Simple');
        assert.equal(profile.get('AdvOut/Encoder'), 'obs_x264');
    } finally {
        globalThis.WebSocket = previousWebSocket;
    }
});

// A scripted OBS for whole-setup tests: a profile store, a stream that can be
// active or stuck reconnecting, and a log of the requests that change something.
// `reject` ({ [requestType]: comment }) makes OBS refuse every request of that
// type with the comment: it changes nothing, and the log still shows it was sent.
function scriptedObs({ profile = new Map(), status = { outputActive: false, outputReconnecting: false }, profileName = 'Streaming', onStart = null, reject = {} } = {}) {
    const order = [];
    const WebSocketImpl = fakeObsWebSocket((ws, request) => {
        const { requestType, requestData = {} } = request;
        const key = `${requestData.parameterCategory}/${requestData.parameterName}`;
        const reply = (data, requestStatus) => queueMicrotask(() => ws.respond(request, data, requestStatus));
        if (Object.hasOwn(reject, requestType)) {
            if (['StartStream', 'StopStream', 'SetStreamServiceSettings', 'SetVideoSettings'].includes(requestType)) order.push(requestType);
            return reply({}, { result: false, comment: reject[requestType] });
        }
        switch (requestType) {
        case 'GetStreamStatus':
            return reply({ ...status });
        case 'StartStream':
            order.push('StartStream');
            status.outputActive = true;
            status.outputReconnecting = false;
            onStart?.(status);
            return reply();
        case 'StopStream':
            order.push('StopStream');
            status.outputActive = false;
            status.outputReconnecting = false;
            return reply();
        case 'GetStreamServiceSettings':
            return reply({ streamServiceType: 'whip_custom', streamServiceSettings: { server: 'http://old.example/whip' } });
        case 'GetVideoSettings':
            return reply({ outputWidth: 2560, outputHeight: 1440 });
        case 'GetProfileParameter':
            return reply({ parameterValue: profile.get(key) ?? '' });
        case 'SetProfileParameter':
            profile.set(key, requestData.parameterValue);
            return reply();
        case 'GetProfileList':
            return reply({ currentProfileName: profileName, profiles: [profileName] });
        case 'GetOutputList':
            return reply({ outputs: [] });
        case 'GetOutputSettings':
            return reply({}, { result: false, comment: 'not found' });
        default:
            if (requestType === 'SetStreamServiceSettings' || requestType === 'SetVideoSettings') order.push(requestType);
            return reply();
        }
    });
    return { WebSocketImpl, order, profile, status };
}

async function configureWith(obs, options) {
    const previousWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = obs.WebSocketImpl;
    const { configureObsStream } = await obsWebSocketModule;
    try {
        return await configureObsStream({
            whipUrl: 'http://127.0.0.1:3001/whip/broadcast/ABC123',
            bearerToken: 'token',
            ...options,
        });
    } finally {
        globalThis.WebSocket = previousWebSocket;
    }
}

const nvencEncoderSettings = {
    videoCodec: 'h264',
    obsEncoderIds: ['obs_nvenc_h264_tex', 'obs_x264'],
    bitrateKbps: 18_000,
    keyframeIntervalSec: 1,
    nvencPreset: 'p5',
    nvencMultipass: 'fullres',
};

test('the encoder settings OBS actually reads are handed over for the current profile', async () => {
    const obs = scriptedObs({ profile: new Map([['Output/Mode', 'Advanced'], ['AdvOut/Encoder', 'obs_nvenc_h264_tex']]) });
    const written = [];

    const result = await configureWith(obs, {
        encoderSettings: nvencEncoderSettings,
        writeEncoderSettings: async (payload) => {
            written.push(payload);
            return { applied: true };
        },
    });

    assert.equal(result.success, true);
    assert.deepEqual(written, [{
        profileName: 'Streaming',
        settings: {
            rate_control: 'CBR',
            bitrate: 18_000,
            keyint_sec: 1,
            bf: 0,
            repeat_headers: true,
            max_bitrate: 18_000,
            preset: 'p5',
            preset2: 'p5',
            tune: 'll',
            multipass: 'fullres',
            lookahead: false,
            disable_scenecut: true,
            profile: 'high',
        },
    }]);
    // The WHIP service in OBS only turns B-frames off when it may apply its settings.
    assert.equal(obs.profile.get('AdvOut/ApplyServiceSettings'), 'true');
    assert.match(result.message, /18000 kbps/);
    assert.match(result.message, /keyframe: 1s/);
    assert.doesNotMatch(result.message, /Warnings/);
    // Nothing is written under a profile section named after the encoder: OBS
    // never reads settings from there.
    assert.equal([...obs.profile.keys()].some((key) => key.startsWith('obs_nvenc_h264_tex/')), false);
});

test('a setup that could not store the encoder settings says what to set by hand', async () => {
    const obs = scriptedObs({ profile: new Map([['Output/Mode', 'Advanced'], ['AdvOut/Encoder', 'obs_nvenc_h264_tex']]) });

    const remote = await configureWith(obs, {
        encoderSettings: nvencEncoderSettings,
        writeEncoderSettings: async () => ({ applied: false, reason: 'not-local' }),
    });
    assert.equal(remote.success, true);
    assert.match(remote.message, /could not set the encoder's own settings/);
    assert.match(remote.message, /bitrate 18000 kbps, keyframe interval 1 s/);
    assert.doesNotMatch(remote.message, /low-latency tuning/);

    const failing = await configureWith(obs, {
        encoderSettings: nvencEncoderSettings,
        writeEncoderSettings: async () => { throw new Error('socket timeout'); },
    });
    assert.match(failing.message, /could not set the encoder's own settings/);

    const without = await configureWith(obs, { encoderSettings: nvencEncoderSettings });
    assert.match(without.message, /could not set the encoder's own settings/);
});

test('an encoder OBS kept from a stream that never connected is released before settings change', async () => {
    // OBS is retrying a room that no longer exists.
    const obs = scriptedObs({
        profile: new Map([['Output/Mode', 'Advanced'], ['AdvOut/Encoder', 'obs_nvenc_h264_tex']]),
        status: { outputActive: true, outputReconnecting: true },
    });

    const result = await configureWith(obs, {
        videoSettings: { outputWidth: 1920, outputHeight: 1080, fpsNumerator: 30, fpsDenominator: 1 },
        encoderSettings: nvencEncoderSettings,
        writeEncoderSettings: async () => ({ applied: true }),
    });

    assert.equal(result.success, true);
    // Stop the retry, point OBS at the server's probe, run a stream there just
    // long enough for OBS to release the old encoder, point OBS at the new
    // room, and only then change the video.
    assert.deepEqual(obs.order, ['StopStream', 'SetStreamServiceSettings', 'StartStream', 'StopStream', 'SetStreamServiceSettings', 'SetVideoSettings']);
    assert.match(result.message, /encoder reset/);
    assert.doesNotMatch(result.message, /Warnings/);
});

test('an idle OBS is assumed to hold an old encoder, because OBS does not say', async () => {
    // What a room that ended while OBS was still streaming leaves behind: OBS
    // retried, set its encoder up again, and was then stopped.
    const obs = scriptedObs({ profile: new Map([['Output/Mode', 'Advanced'], ['AdvOut/Encoder', 'obs_nvenc_h264_tex']]) });

    const result = await configureWith(obs, {
        videoSettings: { outputWidth: 1920, outputHeight: 1080, fpsNumerator: 30, fpsDenominator: 1 },
        encoderSettings: nvencEncoderSettings,
        writeEncoderSettings: async () => ({ applied: true }),
    });

    assert.equal(result.success, true);
    // The probe, its test stream, then the room.
    assert.deepEqual(obs.order, ['SetStreamServiceSettings', 'StartStream', 'StopStream', 'SetStreamServiceSettings', 'SetVideoSettings']);
    assert.match(result.message, /encoder reset/);
    assert.equal(obs.status.outputActive, false);
});

test('a test stream the room refuses is stopped and reported, not waited on', async () => {
    const obs = scriptedObs({
        profile: new Map([['Output/Mode', 'Advanced'], ['AdvOut/Encoder', 'obs_nvenc_h264_tex']]),
        // The stream never connects: OBS goes straight to retrying.
        onStart: (status) => { status.outputReconnecting = true; },
    });

    const startedAt = Date.now();
    const result = await configureWith(obs, {
        encoderSettings: nvencEncoderSettings,
        writeEncoderSettings: async () => ({ applied: true }),
    });

    assert.equal(result.success, true);
    // Tried twice, since a test stream that fails leaves an encoder behind too;
    // then OBS is pointed at the room.
    assert.deepEqual(obs.order, ['SetStreamServiceSettings', 'StartStream', 'StopStream', 'StartStream', 'StopStream', 'SetStreamServiceSettings']);
    assert.match(result.message, /could not run the short test stream/);
    assert.equal(obs.status.outputActive, false);
    assert.ok(Date.now() - startedAt < 3000, 'gave up on the first sign of a retry');
});

test('a stream that was simply live is stopped once, with no extra start', async () => {
    const obs = scriptedObs({
        profile: new Map([['Output/Mode', 'Advanced'], ['AdvOut/Encoder', 'obs_nvenc_h264_tex']]),
        status: { outputActive: true, outputReconnecting: false },
    });
    await configureWith(obs, { encoderSettings: nvencEncoderSettings, writeEncoderSettings: async () => ({ applied: true }) });
    assert.deepEqual(obs.order, ['StopStream', 'SetStreamServiceSettings']);
});

// A fake OBS for the encoder-reset test stream. OBS starts idle, a started
// stream runs, profile parameters are stored, and every request is logged by
// type. `stallStatus(log)` leaves a status poll unanswered when it returns
// true (the poll is already the last entry of the log); `stop(n)` shapes the
// nth StopStream: `refuse` is the comment OBS refuses it with, `staysActive`
// keeps the output up, `activePolls` is how many polls still see it up before
// it is down. `refuseStart` is the comment OBS refuses every StartStream with.
// `stallRequest(requestType, requestData)` leaves any request unanswered when
// it returns true.
function testStreamObs({ stallStatus = () => false, stop = () => ({}), refuseStart = null, stallRequest = () => false, encoderId = 'obs_nvenc_h264_tex' } = {}) {
    const log = [];
    const status = { outputActive: false, outputReconnecting: false };
    const profile = new Map([['Output/Mode', 'Advanced'], ['AdvOut/Encoder', encoderId]]);
    let stops = 0;
    let stillStopping = 0;
    const WebSocketImpl = fakeObsWebSocket((ws, request) => {
        const { requestType, requestData = {} } = request;
        const key = `${requestData.parameterCategory}/${requestData.parameterName}`;
        log.push(requestType);
        if (stallRequest(requestType, requestData)) return undefined;
        const reply = (data, requestStatus) => queueMicrotask(() => ws.respond(request, data, requestStatus));
        switch (requestType) {
        case 'GetProfileParameter':
            return reply({ parameterValue: profile.get(key) ?? '' });
        case 'SetProfileParameter':
            profile.set(key, requestData.parameterValue);
            return reply();
        case 'GetProfileList':
            return reply({ currentProfileName: 'Streaming', profiles: ['Streaming'] });
        case 'GetOutputList':
            return reply({ outputs: [] });
        case 'GetOutputSettings':
            return reply({}, { result: false, comment: 'not found' });
        case 'GetStreamStatus': {
            if (stallStatus(log)) return undefined;
            const answer = { ...status };
            if (stillStopping > 0) {
                stillStopping -= 1;
                if (stillStopping === 0) status.outputActive = false;
            }
            return reply(answer);
        }
        case 'StartStream':
            if (refuseStart) return reply({}, { result: false, comment: refuseStart });
            status.outputActive = true;
            return reply();
        case 'StopStream': {
            stops += 1;
            const { refuse = null, staysActive = false, activePolls = 0 } = stop(stops);
            if (activePolls > 0) stillStopping = activePolls;
            else if (!staysActive) status.outputActive = false;
            return reply({}, refuse ? { result: false, comment: refuse } : undefined);
        }
        case 'GetStreamServiceSettings':
            return reply({ streamServiceType: 'rtmp_custom', streamServiceSettings: { server: 'rtmp://previous.example/live' } });
        case 'GetVideoSettings':
            return reply({ outputWidth: 2560, outputHeight: 1440 });
        default:
            return reply();
        }
    });
    return { WebSocketImpl, log, status };
}

// Every StartStream in a request log is followed by a StopStream before the
// next StartStream.
function assertEveryStartStopped(log) {
    log.forEach((requestType, index) => {
        if (requestType !== 'StartStream') return;
        const stop = log.indexOf('StopStream', index);
        const nextStart = log.indexOf('StartStream', index + 1);
        assert.ok(stop !== -1 && (nextStart === -1 || stop < nextStart),
            `the StartStream at ${index} is not stopped: ${log.join(', ')}`);
    });
}

const resetVideoSettings = { outputWidth: 1920, outputHeight: 1080, fpsNumerator: 30, fpsDenominator: 1 };

test('a test stream whose status request fails mid-run is stopped before the setup fails (VAL-116)', async () => {
    // The first poll after the test stream started gets no answer, and the
    // stream is down only on the second poll after its stop. The test stream's
    // own cleanup waits for that; the rollback's stop gate is shorter (as by
    // default: 4 s against 2.5 s) and could not have confirmed it.
    const obs = testStreamObs({
        stallStatus: (log) => log.at(-2) === 'StartStream',
        stop: () => ({ activePolls: 1 }),
    });

    const result = await configureWith(obs, {
        videoSettings: resetVideoSettings,
        connectionOptions: connectionOptions(obs.WebSocketImpl, { requestTimeoutMs: 50, transactionTimeoutMs: 5000 }),
        transactionOptions: { stopPollIntervalMs: 1, stopPollAttempts: 1 },
        encoderResetOptions: { stopPollIntervalMs: 1, stopPollAttempts: 3 },
    });

    assert.equal(result.success, false);
    assert.equal(result.message, 'OBS request GetStreamStatus timed out after 50ms.');
    assertEveryStartStopped(obs.log);
    // Stopped and seen idle, then the service is restored; the video is never touched.
    assert.deepEqual(obs.log, [
        'GetStreamStatus',
        'GetStreamServiceSettings',
        'SetStreamServiceSettings',
        'StartStream',
        'GetStreamStatus',
        'StopStream',
        'GetStreamStatus',
        'GetStreamStatus',
        'SetStreamServiceSettings',
    ]);
    assert.equal(obs.status.outputActive, false);
});

test('a test stream that cannot be confirmed stopped ends the setup before the video or encoder changes (VAL-116)', async () => {
    const cases = [
        { name: 'OBS refuses the stop', stop: { refuse: 'output busy', staysActive: true }, reason: /StopStream: output busy; output still active after 3ms/ },
        { name: 'OBS accepts the stop and the output stays up', stop: { staysActive: true }, reason: /\(output still active after 3ms\)/ },
    ];
    for (const { name, stop, reason } of cases) {
        const obs = testStreamObs({ stop: () => stop });
        const written = [];

        const result = await configureWith(obs, {
            videoSettings: resetVideoSettings,
            encoderSettings: nvencEncoderSettings,
            writeEncoderSettings: async (payload) => {
                written.push(payload);
                return { applied: true };
            },
            transactionOptions: { stopPollIntervalMs: 1, stopPollAttempts: 3 },
            encoderResetOptions: { stopPollIntervalMs: 1, stopPollAttempts: 3 },
        });

        for (const mutation of ['SetVideoSettings', 'SetProfileParameter', 'SetOutputSettings']) {
            assert.equal(obs.log.includes(mutation), false, `${name}: ${mutation} sent while the test stream may still run`);
        }
        assert.deepEqual(written, [], name);
        assert.equal(result.success, false, name);
        assert.match(result.message, /test stream/, name);
        assert.match(result.message, reason, name);
        // The rollback stops it once more and, as the output stays up, restores nothing.
        assert.match(result.message, /Rollback incomplete: .*output still active after 3ms; skipped SetStreamServiceSettings$/, name);
    }
});

test('a stop OBS refuses for a test stream that is already down is not a failure (VAL-116)', async () => {
    const obs = testStreamObs({ stop: () => ({ refuse: 'output not active' }) });

    const result = await configureWith(obs, {
        videoSettings: resetVideoSettings,
        encoderResetOptions: { stopPollIntervalMs: 1, stopPollAttempts: 3 },
    });

    assert.equal(result.success, true);
    assert.match(result.message, /encoder reset/);
    assert.deepEqual(obs.log.slice(obs.log.indexOf('StopStream')), ['StopStream', 'GetStreamStatus', 'SetStreamServiceSettings', 'GetVideoSettings', 'SetVideoSettings']);
});

test('a test stream OBS refuses to start is still stopped and seen idle before the video changes (VAL-116)', async () => {
    const obs = testStreamObs({ refuseStart: 'not ready' });

    const result = await configureWith(obs, {
        videoSettings: resetVideoSettings,
        encoderResetOptions: { stopPollIntervalMs: 1, stopPollAttempts: 3 },
    });

    assert.equal(result.success, true);
    assert.match(result.message, /could not run the short test stream/);
    // Tried once: a refused start is not retried.
    assert.deepEqual(obs.log.slice(obs.log.indexOf('StartStream')), ['StartStream', 'StopStream', 'GetStreamStatus', 'SetStreamServiceSettings', 'GetVideoSettings', 'SetVideoSettings']);
});

test('a setup that fails after a clean test stream does not stop the stream again in its rollback', async () => {
    const obs = testStreamObs();

    const result = await configureWith(obs, {
        encoderSettings: { videoCodec: 'av1', obsEncoderIds: [] },
        encoderResetOptions: { stopPollIntervalMs: 1, stopPollAttempts: 3 },
    });

    assert.equal(result.success, false);
    assert.match(result.message, /No AV1 OBS encoders/);
    assert.equal(obs.log.filter((requestType) => requestType === 'StopStream').length, 1);
    assert.equal(obs.log.at(-1), 'SetStreamServiceSettings');
});

test('without auto-start an idle OBS still runs the encoder-reset test stream once, and stops it (section-84098610a3c7f7be0c63f39f/Q-001, VAL-117)', async () => {
    // The decision: the reset is kept when autoStart is false; nothing is
    // gated on the flag except the final start. Its test stream goes to the
    // server's probe (section-49e0545c60d121dd3e784d86/Q-002, tested below).
    const obs = testStreamObs();

    const result = await configureWith(obs, {
        autoStart: false,
        videoSettings: resetVideoSettings,
    });

    assert.equal(result.success, true);
    assert.match(result.message, /encoder reset/);
    assert.match(result.message, /Click "Start Streaming" in OBS\.$/);
    assert.equal(obs.log.filter((requestType) => requestType === 'StartStream').length, 1);
    assertEveryStartStopped(obs.log);
    // The stop is confirmed (an idle status) before OBS is pointed at the room
    // and the video changes, and no start follows.
    assert.deepEqual(obs.log.slice(obs.log.indexOf('StartStream')), [
        'StartStream',
        'GetStreamStatus',
        'StopStream',
        'GetStreamStatus',
        'SetStreamServiceSettings',
        'GetVideoSettings',
        'SetVideoSettings',
    ]);
    assert.equal(obs.status.outputActive, false);
});

// ── The encoder-reset test stream goes to the server's probe, never to the room (section-49e0545c60d121dd3e784d86/Q-002) ──

// The room's WHIP URL configureWith() passes, and the probe address next to it
// that lib/whipRoutes.js answers without forwarding the stream to anyone.
const ROOM_WHIP_URL = 'http://127.0.0.1:3001/whip/broadcast/ABC123';
const ROOM_PROBE_URL = 'http://127.0.0.1:3001/whip/broadcast/ABC123/probe';

// Wraps a fake OBS socket class to record where OBS's stream service points
// each time a stream is started (`starts`), and the settings of every service
// write it is sent (`serviceWrites`).
function observeStreamTargets(WebSocketImpl) {
    const starts = [];
    const serviceWrites = [];
    let server = null;
    class ObservedObsSocket extends WebSocketImpl {
        send(payload) {
            const message = JSON.parse(payload);
            if (message.op === 6) {
                const { requestType, requestData } = message.d;
                if (requestType === 'SetStreamServiceSettings') {
                    server = requestData?.streamServiceSettings?.server ?? null;
                    serviceWrites.push(requestData?.streamServiceSettings);
                }
                if (requestType === 'StartStream') starts.push(server);
            }
            super.send(payload);
        }
    }
    return { WebSocketImpl: ObservedObsSocket, starts, serviceWrites };
}

test('without auto-start the encoder-reset test stream runs at the server\'s probe, never at the room\'s WHIP URL (section-49e0545c60d121dd3e784d86/Q-002)', async () => {
    const obs = testStreamObs();
    const observed = observeStreamTargets(obs.WebSocketImpl);

    const result = await configureWith({ WebSocketImpl: observed.WebSocketImpl }, {
        autoStart: false,
        videoSettings: resetVideoSettings,
    });

    assert.equal(result.success, true);
    assert.match(result.message, /encoder reset/);
    assert.match(result.message, /Click "Start Streaming" in OBS\.$/);
    // The one stream OBS ran went to the probe, which no viewer receives.
    assert.deepEqual(observed.starts, [ROOM_PROBE_URL]);
    // OBS is pointed at the room, with the host's token, only once that stream
    // is stopped and seen idle, and before the video changes.
    assert.deepEqual(observed.serviceWrites, [
        { server: ROOM_PROBE_URL, bearer_token: 'token' },
        { server: ROOM_WHIP_URL, bearer_token: 'token' },
    ]);
    assert.deepEqual(obs.log.slice(obs.log.indexOf('StopStream')), [
        'StopStream',
        'GetStreamStatus',
        'SetStreamServiceSettings',
        'GetVideoSettings',
        'SetVideoSettings',
    ]);
    assert.equal(obs.status.outputActive, false);
});

test('with auto-start the only stream sent to the room is the auto-start after the video change; the test stream still goes to the probe (section-49e0545c60d121dd3e784d86/Q-002)', async () => {
    const obs = testStreamObs();
    const observed = observeStreamTargets(obs.WebSocketImpl);

    const result = await configureWith({ WebSocketImpl: observed.WebSocketImpl }, {
        autoStart: true,
        videoSettings: resetVideoSettings,
    });

    assert.equal(result.success, true);
    assert.match(result.message, /encoder reset/);
    assert.match(result.message, /streaming started/);
    assert.deepEqual(observed.starts, [ROOM_PROBE_URL, ROOM_WHIP_URL]);
    assert.ok(obs.log.lastIndexOf('StartStream') > obs.log.indexOf('SetVideoSettings'), obs.log.join(', '));
    assert.equal(obs.status.outputActive, true);
});

test('a setup that fails after the encoder reset puts back the service OBS had before, not the probe (section-49e0545c60d121dd3e784d86/Q-002)', async () => {
    const obs = testStreamObs();
    const observed = observeStreamTargets(obs.WebSocketImpl);

    const result = await configureWith({ WebSocketImpl: observed.WebSocketImpl }, {
        encoderSettings: { videoCodec: 'av1', obsEncoderIds: [] },
        encoderResetOptions: { stopPollIntervalMs: 1, stopPollAttempts: 3 },
    });

    assert.equal(result.success, false);
    assert.match(result.message, /No AV1 OBS encoders/);
    assert.match(result.message, /OBS settings were restored/);
    assert.deepEqual(observed.starts, [ROOM_PROBE_URL]);
    assert.deepEqual(observed.serviceWrites, [
        { server: ROOM_PROBE_URL, bearer_token: 'token' },
        { server: ROOM_WHIP_URL, bearer_token: 'token' },
        { server: 'rtmp://previous.example/live' },
    ]);
});

test('a WHIP URL with no probe address next to it gets no test stream at all, only the restart warning (section-49e0545c60d121dd3e784d86/Q-002)', async () => {
    const obs = testStreamObs();
    const observed = observeStreamTargets(obs.WebSocketImpl);

    const result = await configureWith({ WebSocketImpl: observed.WebSocketImpl }, {
        whipUrl: 'not a URL',
        videoSettings: resetVideoSettings,
    });

    assert.equal(result.success, true);
    assert.match(result.message, /could not run the short test stream.*restart OBS/);
    assert.deepEqual(observed.starts, []);
    assert.deepEqual(observed.serviceWrites, [{ server: 'not a URL', bearer_token: 'token' }]);
});

// ── Rollback after the encoder-reset test stream, or after a stale stream was stopped (section-955d4948143d2e807b437925/Q-2, VAL-141) ──
//
// Failures that come after the test stream ran and was stopped cleanly (ones
// that stop it badly are tested above). Open question Q-2 pins what a rollback
// does here: OBS ends not streaming, and the rollback starts nothing. It left
// open what a rollback does after the setup stopped a stream that was healthy
// and live; that stream was the host's output, and the rollback starts it again
// (as the transaction journals a StopStream: TASK-079), tested after these.

// `order` is the log of the requests that change something (scriptedObs's
// `order`), from the first to the restore of the service OBS had before, for an
// OBS that was idle when the setup began.
const failuresAfterTestStream = [
    {
        name: 'no AV1 encoder is available',
        setup: { encoderSettings: { ...nvencEncoderSettings, videoCodec: 'av1', obsEncoderIds: [] } },
        reject: {},
        message: /No AV1 OBS encoders/,
        order: ['SetStreamServiceSettings', 'StartStream', 'StopStream', 'SetStreamServiceSettings', 'SetStreamServiceSettings'],
    },
    {
        // The video restore is a rollback step between the room and the old service.
        name: 'OBS refuses every encoder write after the video changed',
        setup: { videoSettings: resetVideoSettings, encoderSettings: nvencEncoderSettings },
        reject: { SetProfileParameter: 'denied' },
        message: /Failed to set OBS stream encoder/,
        order: ['SetStreamServiceSettings', 'StartStream', 'StopStream', 'SetStreamServiceSettings', 'SetVideoSettings', 'SetVideoSettings', 'SetStreamServiceSettings'],
    },
];

// `wrap` may replace the fake OBS socket class with one built on it.
async function failAfterTestStream(failure, status, wrap = (WebSocketImpl) => WebSocketImpl) {
    const obs = scriptedObs({
        profile: new Map([['Output/Mode', 'Advanced'], ['AdvOut/Encoder', 'obs_nvenc_h264_tex']]),
        status,
        reject: failure.reject,
    });
    const observed = observeStreamTargets(wrap(obs.WebSocketImpl));
    const result = await configureWith({ WebSocketImpl: observed.WebSocketImpl }, {
        ...failure.setup,
        transactionOptions: { videoSettleMs: 1, stopPollIntervalMs: 1, stopPollAttempts: 3 },
        encoderResetOptions: { stopPollIntervalMs: 1, stopPollAttempts: 3 },
    });
    return { obs, observed, result };
}

// Every stream service write of such a setup: the probe, the room, and the
// service scriptedObs reports OBS had before (the rollback's restore).
const SERVICE_WRITES_THROUGH_RESTORE = [
    { server: ROOM_PROBE_URL, bearer_token: 'token' },
    { server: ROOM_WHIP_URL, bearer_token: 'token' },
    { server: 'http://old.example/whip' },
];

test('a setup that fails after the encoder-reset test stream ends with OBS not streaming, and its rollback starts no stream (VAL-141)', async () => {
    for (const failure of failuresAfterTestStream) {
        const { obs, observed, result } = await failAfterTestStream(failure);

        assert.equal(result.success, false, failure.name);
        assert.match(result.message, failure.message, failure.name);
        assert.doesNotMatch(result.message, /Rollback incomplete/, failure.name);
        // The one stream OBS ran went to the probe; the rollback added no start,
        // and the log ends with the restore of the service OBS had before.
        assert.deepEqual(obs.order, failure.order, failure.name);
        assert.notEqual(obs.order.at(-1), 'StartStream', failure.name);
        assert.deepEqual(observed.starts, [ROOM_PROBE_URL], failure.name);
        assert.deepEqual(observed.serviceWrites, SERVICE_WRITES_THROUGH_RESTORE, failure.name);
        assert.deepEqual(obs.status, { outputActive: false, outputReconnecting: false }, failure.name);
    }
});

test('a setup that fails after it stopped a stream stuck retrying a dead room puts the previous service back after the test stream, never the probe or the room (VAL-141)', async () => {
    for (const failure of failuresAfterTestStream) {
        const stale = { outputActive: true, outputReconnecting: true };
        const { obs, observed, result } = await failAfterTestStream(failure, stale);

        assert.equal(result.success, false, failure.name);
        assert.match(result.message, failure.message, failure.name);
        assert.doesNotMatch(result.message, /Rollback incomplete/, failure.name);
        // The retry is stopped before anything changes, then the same sequence
        // as for an idle OBS, up to the restore of the previous service.
        const throughRestore = ['StopStream', ...failure.order];
        assert.deepEqual(obs.order.slice(0, throughRestore.length), throughRestore, failure.name);
        assert.deepEqual(observed.serviceWrites, SERVICE_WRITES_THROUGH_RESTORE, failure.name);
        // The only stream started before the previous service is back is the test stream at the probe.
        assert.equal(observed.starts[0], ROOM_PROBE_URL, failure.name);
        assert.ok(!observed.starts.includes(ROOM_WHIP_URL), `${failure.name}: a stream was started at the room`);
    }
});

// A rollback that undid the stop of a stream that was only retrying would start
// it again once the previous service is back: OBS would end retrying the room
// that no longer exists. Open question Q-2 pins this case to "ends not streaming".
test('a setup that fails after it stopped a stream stuck retrying a dead room leaves OBS not streaming, and the rollback starts nothing', async () => {
    for (const failure of failuresAfterTestStream) {
        const stale = { outputActive: true, outputReconnecting: true };
        const { obs, observed, result } = await failAfterTestStream(failure, stale);

        assert.equal(result.success, false, failure.name);
        const restored = ['StopStream', ...failure.order].length;
        assert.deepEqual(obs.order.slice(restored), [], `${failure.name}: the rollback sent ${obs.order.slice(restored).join(', ')} after it restored the previous service`);
        assert.deepEqual(observed.starts, [ROOM_PROBE_URL], failure.name);
        assert.deepEqual(obs.status, { outputActive: false, outputReconnecting: false }, failure.name);
    }
});

test('a failed setup that stopped a stream stuck retrying a dead room says that stream was left stopped', async () => {
    for (const failure of failuresAfterTestStream) {
        const stale = { outputActive: true, outputReconnecting: true };
        const { result } = await failAfterTestStream(failure, stale);

        assert.match(result.message, failure.message, failure.name);
        assert.match(result.message, /OBS was retrying a stream whose target did not answer when the setup began; that stream was left stopped\./, failure.name);
        assert.doesNotMatch(result.message, /started again/, failure.name);
    }
});

// What a rollback does after the setup stopped a stream OBS reported live and
// not retrying: that was the host's output, and its target answered, so the
// rollback puts the service it streamed to back and starts it again, after the
// video settle time. No test stream runs for it (stopping it released the
// encoder), so the requests are those of an idle OBS without the probe and its
// test stream, with the start at the end.
test('a setup that fails after it stopped a healthy live stream puts the previous service back and starts that stream again, and says so (section-955d4948143d2e807b437925/Q-2)', async () => {
    for (const failure of failuresAfterTestStream) {
        const live = { outputActive: true, outputReconnecting: false };
        const { obs, observed, result } = await failAfterTestStream(failure, live);

        assert.equal(result.success, false, failure.name);
        assert.match(result.message, failure.message, failure.name);
        assert.doesNotMatch(result.message, /Rollback incomplete/, failure.name);
        assert.deepEqual(obs.order, ['StopStream', ...failure.order.slice(3), 'StartStream'], failure.name);
        assert.deepEqual(observed.serviceWrites, SERVICE_WRITES_THROUGH_RESTORE.slice(1), failure.name);
        assert.deepEqual(observed.starts, ['http://old.example/whip'], failure.name);
        assert.deepEqual(obs.status, { outputActive: true, outputReconnecting: false }, failure.name);
        assert.match(result.message, /The stream OBS was running when the setup began was started again\./, failure.name);
        assert.doesNotMatch(result.message, /left stopped/, failure.name);
    }
});

// Refuses the first `count` GetStreamStatus requests a setup sends, as an OBS
// that cannot read its stream output at that moment would, and answers the rest.
function refuseStreamStatus(count) {
    return (WebSocketImpl) => {
        let refused = 0;
        return class StatusRefusedSocket extends WebSocketImpl {
            send(payload) {
                const message = JSON.parse(payload);
                if (refused < count && message.op === 6 && message.d.requestType === 'GetStreamStatus') {
                    refused += 1;
                    queueMicrotask(() => this.respond(message.d, {}, { result: false, comment: 'not ready' }));
                    return;
                }
                super.send(payload);
            }
        };
    };
}

// A stream the rollback cannot know was live is not started again: starting it
// puts what OBS shows on the wire to whatever the restored service names, and
// if that is a target that is gone OBS retries it and sets its encoder up once
// more. Left stopped, it is one click in OBS, and the result says so.
test('a setup that fails after it stopped a stream OBS did not report as live leaves OBS not streaming, and the rollback starts nothing', async () => {
    for (const failure of failuresAfterTestStream) {
        // OBS says the output is up but not whether it is retrying: it is
        // stopped, the encoder reset runs as for a retrying stream, and nothing
        // follows the restore of the previous service.
        const partial = { outputActive: true };
        const fromPartial = await failAfterTestStream(failure, partial);
        const restored = ['StopStream', ...failure.order];
        assert.equal(fromPartial.result.success, false, failure.name);
        assert.doesNotMatch(fromPartial.result.message, /Rollback incomplete/, failure.name);
        assert.deepEqual(fromPartial.obs.order, restored, `${failure.name}, partial status`);
        assert.deepEqual(fromPartial.observed.starts, [ROOM_PROBE_URL], `${failure.name}, partial status`);
        assert.deepEqual(fromPartial.obs.status, { outputActive: false, outputReconnecting: false }, `${failure.name}, partial status`);
        assert.match(fromPartial.result.message, /OBS did not report whether the stream it had when the setup began was live, so that stream was left stopped\./, failure.name);
        assert.doesNotMatch(fromPartial.result.message, /started again/, failure.name);
    }
});

test('a live stream whose status OBS first refuses to give is found on a later try, stopped, and started again by a failed setup', async () => {
    const [failure] = failuresAfterTestStream;
    const live = { outputActive: true, outputReconnecting: false };
    const { obs, observed, result } = await failAfterTestStream(failure, live, refuseStreamStatus(2));
    assert.equal(result.success, false);
    // As for a live stream read at once: no test stream, and the start at the end.
    assert.deepEqual(obs.order, ['StopStream', ...failure.order.slice(3), 'StartStream']);
    assert.deepEqual(observed.starts, ['http://old.example/whip']);
    assert.match(result.message, /The stream OBS was running when the setup began was started again\./);
});

test('a stream status OBS never gives ends the setup before anything changed, with the stream still running', async () => {
    const live = { outputActive: true, outputReconnecting: false };
    const { obs, observed, result } = await failAfterTestStream(failuresAfterTestStream[0], live, refuseStreamStatus(Infinity));
    assert.equal(result.success, false);
    assert.match(result.message, /^OBS did not say whether it is streaming, so nothing was changed in it\./);
    assert.deepEqual(obs.order, []);
    assert.deepEqual(observed.serviceWrites, []);
    assert.equal(obs.status.outputActive, true);
});

// Leaves the first StopStream unanswered; `carriedOut` says whether OBS stops
// the stream all the same. `silent` leaves every later request unanswered too.
function unansweredStop({ carriedOut, silent = false }) {
    return (WebSocketImpl) => {
        let seen = false;
        return class UnansweredStopSocket extends WebSocketImpl {
            send(payload) {
                const message = JSON.parse(payload);
                if (seen && silent) return;
                if (seen || message.op !== 6 || message.d.requestType !== 'StopStream') {
                    super.send(payload);
                    return;
                }
                seen = true;
                if (!carriedOut) return;
                const respond = this.respond;
                this.respond = () => {};
                super.send(payload);
                setTimeout(() => { this.respond = respond; }, 1);
            }
        };
    };
}

async function failWithUnansweredStop(options) {
    const [failure] = failuresAfterTestStream;
    const live = { outputActive: true, outputReconnecting: false };
    const { obs, observed, result } = await failAfterTestStream(
        { ...failure, setup: { ...failure.setup, connectionOptions: { requestTimeoutMs: 40 } } }, live, unansweredStop(options),
    );
    assert.equal(result.success, false);
    return { failure, obs, observed, result };
}

test('a stop of the live stream that OBS carries out but does not answer is taken as done, and a failed setup starts the stream again', async () => {
    const { failure, obs, observed, result } = await failWithUnansweredStop({ carriedOut: true });
    assert.match(result.message, failure.message);
    assert.deepEqual(obs.order, ['StopStream', ...failure.order.slice(3), 'StartStream']);
    assert.deepEqual(observed.starts, ['http://old.example/whip']);
    assert.equal(obs.status.outputActive, true);
    assert.match(result.message, /The stream OBS was running when the setup began was started again\./);
});

test('a stop of the live stream that OBS neither answers nor confirms ends the setup and is reported', async () => {
    const running = await failWithUnansweredStop({ carriedOut: false });
    assert.match(running.result.message, /still streaming to a previous target and could not be stopped: OBS request StopStream timed out after 40ms\. OBS may still carry out the stop\./);
    assert.deepEqual(running.observed.serviceWrites, []);

    const unknown = await failWithUnansweredStop({ carriedOut: false, silent: true });
    assert.match(unknown.result.message, /OBS request StopStream timed out after 40ms\. Whether the stream OBS was running stopped is not known: check it in OBS\./);
    assert.deepEqual(unknown.observed.serviceWrites, []);
});

test('a teardown stop OBS does not answer is sent once more, and reported when that gets no answer either', async () => {
    const { stopObsStream } = await obsWebSocketModule;
    for (const [answered, expected] of [
        [2, { success: true, message: 'OBS streaming stopped.' }],
        [Infinity, {
            success: false,
            unconfirmed: true,
            message: 'OBS did not confirm that it stopped streaming. Check OBS, and press Stop Streaming there if it still runs.',
        }],
    ]) {
        let stops = 0;
        const WebSocketImpl = fakeObsWebSocket((ws, request) => {
            assert.equal(request.requestType, 'StopStream');
            stops += 1;
            if (stops >= answered) queueMicrotask(() => ws.respond(request));
        });
        const result = await stopObsStream({ connectionOptions: connectionOptions(WebSocketImpl, { requestTimeoutMs: 20 }) });
        assert.deepEqual(result, expected);
        assert.equal(stops, 2);
    }

    // An OBS that is closed is not streaming: nothing to report.
    class ClosedObs { constructor() { queueMicrotask(() => this.onerror?.()); } close() {} }
    const closed = await stopObsStream({ connectionOptions: connectionOptions(ClosedObs) });
    assert.equal(closed.success, false);
    assert.equal(closed.unconfirmed, undefined);
});

// A setup that fails after the encoder settings file was written. The first
// run has the auto-start refused, as the issue has it; the others leave the
// colour space write unanswered, which ends the setup at once, a request
// timeout later.
const av1FileSetup = {
    encoderSettings: { videoCodec: 'av1', obsEncoderIds: ['obs_nvenc_av1_tex'], bitrateKbps: 18_000, keyframeIntervalSec: 1 },
    transactionOptions: { stopPollIntervalMs: 1, stopPollAttempts: 3 },
    encoderResetOptions: { stopPollIntervalMs: 1, stopPollAttempts: 3 },
};
// What the encoder file held before the setup wrote it, as a server that can
// restore it would report.
const encoderFileBefore = { rate_control: 'CBR', bitrate: 6000, keyint_sec: 2, bf: 2, lookahead: true };

function stallFirstColorSpaceWrite() {
    let stalled = false;
    return (requestType, requestData) => {
        if (stalled || requestType !== 'SetProfileParameter' || requestData?.parameterName !== 'ColorSpace') return false;
        stalled = true;
        return true;
    };
}

test('a failed auto-start writes the previous encoder settings file back before it says OBS was restored (VAL-118)', async () => {
    // OBS already holds the AV1 encoder, so no restart is needed and the auto-start is attempted.
    const obs = testStreamObs({ refuseStart: 'output busy', encoderId: 'obs_nvenc_av1_tex' });
    const calls = [];

    const result = await configureWith(obs, {
        ...av1FileSetup,
        autoStart: true,
        writeEncoderSettings: async (payload) => {
            calls.push({ ...payload, startsSoFar: obs.log.filter((requestType) => requestType === 'StartStream').length });
            return calls.length === 1 ? { applied: true, previous: encoderFileBefore } : { applied: true };
        },
    });

    assert.equal(result.success, false);
    assert.match(result.message, /^OBS configured, but auto-start failed: output busy /);
    assert.equal(calls.length, 2, 'the file is written once and restored once');
    assert.equal(calls[0].settings.bitrate, 18_000);
    // Two starts were sent by then: the encoder-reset test stream and the refused auto-start.
    assert.deepEqual(calls[1], { profileName: 'Streaming', settings: encoderFileBefore, startsSoFar: 2 });
    assert.match(result.message, /OBS settings were restored\. Disable AV1 mode/);
    assert.doesNotMatch(result.message, /Rollback incomplete/);
});

test('a setup that ends after the encoder settings file was written says when the file could not be put back (VAL-118)', async () => {
    const cases = [
        {
            name: 'the server reports no previous contents',
            first: { applied: true },
            restores: 0,
            failure: 'encoder settings file: not restored (its previous contents are not known)',
        },
        {
            name: 'the previous contents are empty',
            first: { applied: true, previous: {} },
            restores: 0,
            failure: 'encoder settings file: not restored (its previous contents are not known)',
        },
        {
            name: 'the previous contents are not settings',
            first: { applied: true, previous: 'bitrate=6000' },
            restores: 0,
            failure: 'encoder settings file: not restored (its previous contents are not known)',
        },
        {
            name: 'the server refuses the restore',
            first: { applied: true, previous: encoderFileBefore },
            restore: async () => ({ applied: false, reason: 'write-failed' }),
            restores: 1,
            failure: 'encoder settings file: not restored (write-failed)',
        },
        {
            name: 'the restore gets no answer',
            first: { applied: true, previous: encoderFileBefore },
            restore: async () => { throw new Error('Request "obs-encoder-settings" timed out after 5s'); },
            restores: 1,
            failure: 'encoder settings file: not restored (Request "obs-encoder-settings" timed out after 5s)',
        },
    ];
    for (const { name, first, restore, restores, failure } of cases) {
        const obs = testStreamObs({ stallRequest: stallFirstColorSpaceWrite() });
        const calls = [];

        const result = await configureWith(obs, {
            ...av1FileSetup,
            connectionOptions: connectionOptions(obs.WebSocketImpl, { requestTimeoutMs: 50, transactionTimeoutMs: 5000 }),
            writeEncoderSettings: async (payload) => {
                calls.push(payload);
                return calls.length === 1 ? first : restore(payload);
            },
        });

        assert.equal(result.success, false, name);
        assert.match(result.message, /^OBS request SetProfileParameter timed out after 50ms\./, name);
        assert.equal(calls.length, 1 + restores, name);
        if (restores) assert.deepEqual(calls[1], { profileName: 'Streaming', settings: encoderFileBefore }, name);
        assert.ok(result.message.includes(`Rollback incomplete: ${failure}`), `${name}: ${result.message}`);
        assert.doesNotMatch(result.message, /were restored/, name);
    }
});

test('a file write the server did not apply leaves nothing to put back (VAL-118)', async () => {
    const answers = [
        async () => ({ applied: false, reason: 'not-local' }),
        async () => { throw new Error('socket timeout'); },
    ];
    for (const answer of answers) {
        const obs = testStreamObs({ stallRequest: stallFirstColorSpaceWrite() });
        const calls = [];

        const result = await configureWith(obs, {
            ...av1FileSetup,
            connectionOptions: connectionOptions(obs.WebSocketImpl, { requestTimeoutMs: 50, transactionTimeoutMs: 5000 }),
            writeEncoderSettings: async (payload) => {
                calls.push(payload);
                return answer();
            },
        });

        assert.equal(result.success, false);
        assert.equal(calls.length, 1);
        assert.doesNotMatch(result.message, /Rollback incomplete/);
        assert.match(result.message, /OBS settings were restored\. Disable AV1 mode/);
    }
});

test('a rollback that begins while the encoder settings file is being written does not claim it was restored (VAL-118)', async () => {
    // OBS is live, so the setup goes straight on to the file; the server's
    // answer comes only after the deadline has rolled the setup back.
    const obs = scriptedObs({
        profile: new Map([['Output/Mode', 'Advanced'], ['AdvOut/Encoder', 'obs_nvenc_h264_tex']]),
        status: { outputActive: true, outputReconnecting: false },
    });
    const calls = [];
    let answerWrite = null;

    const result = await configureWith(obs, {
        ...av1FileSetup,
        connectionOptions: connectionOptions(obs.WebSocketImpl, { requestTimeoutMs: 5000, transactionTimeoutMs: 300, deadlineGraceMs: 3000 }),
        writeEncoderSettings: (payload) => {
            calls.push(payload);
            return new Promise((resolve) => { answerWrite = () => resolve({ applied: true, previous: encoderFileBefore }); });
        },
    });
    answerWrite?.();

    assert.equal(result.success, false);
    assert.match(result.message, /^OBS setup timed out after 300ms\./);
    assert.ok(
        result.message.includes('Rollback incomplete: encoder settings file: not restored (a write of it was still under way'),
        result.message,
    );
    assert.doesNotMatch(result.message, /were restored/);
    assert.equal(calls.length, 1, 'nothing is written back for contents that were never reported');
});

test('a changed encoder or output mode is reported as needing an OBS restart', async () => {
    const simple = scriptedObs({ profile: new Map([['Output/Mode', 'Simple'], ['AdvOut/Encoder', 'obs_nvenc_h264_tex']]) });
    const fromSimple = await configureWith(simple, { encoderSettings: nvencEncoderSettings, writeEncoderSettings: async () => ({ applied: true }) });
    assert.match(fromSimple.message, /only after it restarts/);

    const x264 = scriptedObs({ profile: new Map([['Output/Mode', 'Advanced'], ['AdvOut/Encoder', 'obs_x264']]) });
    const fromX264 = await configureWith(x264, { encoderSettings: nvencEncoderSettings, writeEncoderSettings: async () => ({ applied: true }) });
    assert.match(fromX264.message, /H\.264 NVENC in Advanced output mode only after it restarts/);
    assert.equal(x264.profile.get('AdvOut/Encoder'), 'obs_nvenc_h264_tex');
});

test('auto-start is not sent when OBS needs a restart for the new output mode, and the result says so (VAL-119)', async () => {
    // A live output is stopped first, so the encoder-reset test stream does not
    // run and the order log shows only the auto-start.
    const obs = scriptedObs({
        profile: new Map([['Output/Mode', 'Simple'], ['AdvOut/Encoder', 'obs_nvenc_h264_tex']]),
        status: { outputActive: true, outputReconnecting: false },
    });

    const result = await configureWith(obs, {
        autoStart: true,
        encoderSettings: nvencEncoderSettings,
        writeEncoderSettings: async () => ({ applied: true }),
    });

    assert.equal(result.success, true);
    assert.equal(result.restartRequired, true);
    assert.match(result.message, /only after it restarts/);
    assert.equal(obs.order.includes('StartStream'), false, `StartStream was sent: ${obs.order.join(', ')}`);
    assert.equal(obs.status.outputActive, false);
});

test('with no restart needed, auto-start still starts the stream and the result says no restart is needed', async () => {
    const obs = scriptedObs({
        profile: new Map([['Output/Mode', 'Advanced'], ['AdvOut/Encoder', 'obs_nvenc_h264_tex']]),
        status: { outputActive: true, outputReconnecting: false },
    });

    const result = await configureWith(obs, {
        autoStart: true,
        encoderSettings: nvencEncoderSettings,
        writeEncoderSettings: async () => ({ applied: true }),
    });

    assert.equal(result.success, true);
    assert.equal(result.restartRequired, false);
    assert.deepEqual(obs.order, ['StopStream', 'SetStreamServiceSettings', 'StartStream']);
    assert.equal(obs.status.outputActive, true);
});

test('the encoder is chosen from the ones OBS has, not from the page\'s guess at the GPU', async () => {
    // The page could not see the GPU and asked for x264; OBS has NVENC.
    const obs = scriptedObs({ profile: new Map([['Output/Mode', 'Advanced'], ['AdvOut/Encoder', 'obs_nvenc_h264_tex']]) });
    const written = [];

    const result = await configureWith(obs, {
        encoderSettings: { ...nvencEncoderSettings, obsEncoderIds: ['obs_x264'] },
        listEncoders: async () => ['ffmpeg_svt_av1', 'obs_nvenc_h264_tex', 'obs_nvenc_av1_tex', 'obs_x264'],
        writeEncoderSettings: async (payload) => {
            written.push(payload);
            return { applied: true };
        },
    });

    assert.equal(result.success, true);
    assert.equal(obs.profile.get('AdvOut/Encoder'), 'obs_nvenc_h264_tex');
    assert.equal(written[0].settings.tune, 'll');
    assert.match(result.message, /H\.264 NVENC/);
    assert.doesNotMatch(result.message, /Warnings/);
});

test('an encoder list that cannot be fetched leaves the page\'s own choice', async () => {
    const obs = scriptedObs({ profile: new Map([['Output/Mode', 'Advanced'], ['AdvOut/Encoder', 'obs_x264']]) });

    const result = await configureWith(obs, {
        encoderSettings: { ...nvencEncoderSettings, obsEncoderIds: ['obs_x264'] },
        listEncoders: async () => { throw new Error('socket timeout'); },
        writeEncoderSettings: async () => ({ applied: true }),
    });

    assert.equal(result.success, true);
    assert.equal(obs.profile.get('AdvOut/Encoder'), 'obs_x264');
    assert.match(result.message, /x264 preset/);
});

test('AV1 is refused, and OBS left as it was, when OBS has no AV1 encoder', async () => {
    const obs = scriptedObs({ profile: new Map([['Output/Mode', 'Advanced'], ['AdvOut/Encoder', 'obs_nvenc_h264_tex']]) });

    const result = await configureWith(obs, {
        encoderSettings: { ...nvencEncoderSettings, videoCodec: 'av1', obsEncoderIds: ['obs_nvenc_av1_tex', 'av1_texture_amf'] },
        listEncoders: async () => ['obs_nvenc_h264_tex', 'obs_x264'],
        writeEncoderSettings: async () => ({ applied: true }),
    });

    assert.equal(result.success, false);
    assert.match(result.message, /OBS has no AV1 encoder on this machine/);
    assert.equal(obs.profile.get('AdvOut/Encoder'), 'obs_nvenc_h264_tex');
});

test('configureObsStream reports connected, then configured, and stops reporting when the setup fails', async () => {
    const { configureObsStream } = await obsWebSocketModule;
    const previousWebSocket = globalThis.WebSocket;
    const options = {
        whipUrl: 'http://127.0.0.1:8889/whip/broadcast/ABC123',
        bearerToken: 'token',
        autoStart: false,
        videoSettings: { outputWidth: 1280, outputHeight: 720, fpsNumerator: 60, fpsDenominator: 1 },
    };
    const succeedingObs = fakeObsWebSocket(withStream((ws, request) => {
        if (request.requestType === 'GetVideoSettings') {
            queueMicrotask(() => ws.respond(request, { outputWidth: 1920, outputHeight: 1080 }));
            return;
        }
        queueMicrotask(() => ws.respond(request));
    }));
    const refusingObs = fakeObsWebSocket((ws, request) => {
        const { requestType } = request;
        if (requestType === 'GetStreamStatus') {
            queueMicrotask(() => ws.respond(request, { outputActive: true, outputReconnecting: false }));
            return;
        }
        if (requestType === 'StopStream') {
            queueMicrotask(() => ws.respond(request, {}, { result: false, comment: 'output busy' }));
            return;
        }
        queueMicrotask(() => ws.respond(request));
    });

    try {
        globalThis.WebSocket = succeedingObs;
        const succeeded = [];
        const success = await configureObsStream({ ...options, onProgress: (stage) => succeeded.push(stage) });
        assert.equal(success.success, true);
        assert.deepEqual(succeeded, ['connected', 'configured']);

        globalThis.WebSocket = refusingObs;
        const refused = [];
        const failure = await configureObsStream({ ...options, onProgress: (stage) => refused.push(stage) });
        assert.equal(failure.success, false);
        assert.match(failure.message, /still streaming to a previous target/);
        assert.deepEqual(refused, ['connected']);

        // A callback that throws is only a display problem; the setup goes on.
        globalThis.WebSocket = succeedingObs;
        const thrown = [];
        const despiteThrow = await configureObsStream({
            ...options,
            onProgress: (stage) => {
                thrown.push(stage);
                throw new Error('render failed');
            },
        });
        assert.equal(despiteThrow.success, true);
        assert.match(despiteThrow.message, /OBS configured/);
        assert.deepEqual(thrown, ['connected', 'configured']);
    } finally {
        globalThis.WebSocket = previousWebSocket;
    }
});
