const test = require('node:test');
const assert = require('node:assert/strict');

const { describeVideoPorts } = require('../lib/videoPorts');

const REMOTE = '203.0.113.50';

function describe(over) {
    return describeVideoPorts({
        rtcListenIp: '0.0.0.0',
        publicIp: null,
        publicIpDetected: false,
        lanIp: '192.168.1.20',
        clientIp: REMOTE,
        onThisMachine: false,
        ...over,
    });
}

test('video ports are open to everyone when the operator set a public address for them', () => {
    assert.equal(describe({ publicIp: '198.51.100.7' }), 'open');
    // The machine's own address is a public one, as on a rented server.
    assert.equal(describe({ lanIp: '198.51.100.7' }), 'open');
});

test('video ports are closed to a remote viewer when only a local address is offered', () => {
    assert.equal(describe({}), 'closed');
    assert.equal(describe({ lanIp: '100.101.102.103' }), 'closed', 'a private overlay address is no public one');
    assert.equal(describe({ lanIp: '169.254.3.4' }), 'closed');
});

test('a media listener on the loopback is reached from this machine only', () => {
    for (const rtcListenIp of ['127.0.0.1', '::1']) {
        assert.equal(describe({ rtcListenIp, publicIp: '198.51.100.7' }), 'closed');
        assert.equal(describe({ rtcListenIp, clientIp: '192.168.1.30' }), 'closed');
        assert.equal(describe({ rtcListenIp, clientIp: '127.0.0.1', onThisMachine: true }), 'open');
    }
});

test('the server does not claim to know what it cannot', () => {
    // Detected: the address is right, but its ports may be shut at the router.
    assert.equal(describe({ publicIp: '198.51.100.7', publicIpDetected: true }), 'unknown');
    // On some local network, not necessarily the server's.
    assert.equal(describe({ clientIp: '192.168.1.30' }), 'unknown');
    assert.equal(describe({ clientIp: '100.101.102.104' }), 'unknown');
    assert.equal(describe({ clientIp: '' }), 'unknown');
});
