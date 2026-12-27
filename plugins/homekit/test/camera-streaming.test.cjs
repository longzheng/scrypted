// Run from plugins/homekit with npx tsx --test test/camera-streaming.test.cjs
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const dgram = require('node:dgram');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { mock, test } = require('node:test');
const { setImmediate: tick } = require('node:timers/promises');

const endpointManager = { getLocalAddresses: async () => ['127.0.0.1'] };
const mediaManager = {
    async convertMediaObjectToJSON() {
        return { container: 'rtsp', mediaStreamOptions: { video: { codec: 'h264' }, audio: null } };
    },
    async convertMediaObject(feedback) { return feedback; },
};
exports.getScryptedStatic = () => ({ endpointManager, systemManager: {}, mediaManager });
process.env.SCRYPTED_SDK_CJS_MODULE = __filename;
// The plugin host normally supplies this manifest.
const read = fs.readFileSync;
const files = mock.method(fs, 'readFileSync', (file, ...args) =>
    file === '../sdk.json' ? Buffer.from('{}') : read(file, ...args));
require('@scrypted/sdk');
files.mock.restore();

const { AudioStreamingCodecType, StreamRequestTypes } = require('../src/hap');
const { createCameraStreamingDelegate } = require('../src/types/camera/camera-streaming');
const { ProtectionProfileAes128CmHmacSha1_80: profile } = require('@koush/werift-src/packages/rtp/src/srtp/const');
const { SrtcpSession } = require('@koush/werift-src/packages/rtp/src/srtp/srtcp');
const { RtcpRrPacket } = require('@koush/werift-src/packages/rtp/src/rtcp/rr');

function fixture(t, bind = socket => queueMicrotask(() => socket.emit('listening'))) {
    const sockets = new Set();
    t.mock.method(dgram, 'createSocket', () => {
        const socket = Object.assign(new EventEmitter(), {
            bind() { bind(socket); },
            address: () => ({ port: 1234 }),
            setSendBufferSize() {},
            close(done) {
                sockets.delete(socket);
                done();
            },
        });
        sockets.add(socket);
        return socket;
    });

    // Hold START at the camera call so the test can exercise the RTCP timer
    // without opening a stream or launching FFmpeg.
    let finish;
    const getVideoStream = t.mock.fn(() => new Promise(resolve => finish = resolve));
    const camera = { interfaces: ['VideoCamera'], getVideoStream };
    const plugin = { snapshotThrottles: new Map(), storageSettings: { values: { slowConnections: [] } } };
    const log = { log() {}, warn: t.mock.fn(), error: t.mock.fn() };
    const delegate = createCameraStreamingDelegate(camera, log, { getItem() {} }, plugin);
    const sessionID = 'stream';
    const info = () => ({ srtp_key: randomBytes(16), srtp_salt: randomBytes(14), port: 3333 });
    const video = info();
    const prepare = () => new Promise((resolve, reject) => delegate.prepareStream({
        sessionID, sourceAddress: '127.0.0.1', targetAddress: '127.0.0.1', addressVersion: 'ipv4',
        audio: info(), video,
    }, (err, response) => err ? reject(err) : resolve(response)).catch(reject));
    const start = () => delegate.handleStreamRequest({
        sessionID, type: StreamRequestTypes.START, video: { width: 1280, height: 720 },
        audio: { codec: AudioStreamingCodecType.OPUS, packet_time: 20 },
    }, assert.ifError);
    const stop = () => delegate.handleStreamRequest({ sessionID, type: StreamRequestTypes.STOP }, assert.ifError);
    t.after(async () => {
        await stop();
        finish?.();
    });
    return { prepare, start, stop, video, sockets, getVideoStream, log, finish: feedback => finish?.(feedback) };
}

function controller({ srtp_key: key, srtp_salt: salt }) {
    return new SrtcpSession({ profile, keys: {
        localMasterKey: key, localMasterSalt: salt, remoteMasterKey: key, remoteMasterSalt: salt,
    } });
}

for (const when of ['before START', 'after START', 'absent']) {
    test('first video RTCP report ' + when, async t => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const f = fixture(t);
        await f.prepare();
        const [socket] = f.sockets;
        const report = controller(f.video).encrypt(new RtcpRrPacket({ ssrc: 1234 }).serialize());
        socket.emit('message', Buffer.alloc(12));
        if (when === 'before START')
            socket.emit('message', report);
        t.mock.timers.tick(1500);
        const started = f.start();
        await tick();
        assert.equal(f.getVideoStream.mock.callCount(), 1);
        if (when === 'after START')
            socket.emit('message', report);
        await tick();
        t.mock.timers.tick(999);
        await tick();
        assert.equal(f.log.warn.mock.callCount(), 0);
        t.mock.timers.tick(1);
        await tick();
        assert.equal(f.log.warn.mock.callCount(), when === 'absent' ? 1 : 0);
        await f.stop();
        f.finish();
        await started;
        assert.equal(socket.listenerCount('message'), 0);
    });
}

test('subsequent reports reach stream feedback once and STOP removes the listener', async t => {
    const f = fixture(t);
    await f.prepare();
    const [video] = f.sockets;
    const sender = controller(f.video);
    const received = [];
    const started = f.start();
    await tick();
    f.finish({ onRtcp: packet => received.push(packet) });
    await tick();
    const reports = [1234, 5678].map(ssrc => new RtcpRrPacket({ ssrc }).serialize());
    for (const report of reports)
        video.emit('message', sender.encrypt(report));
    // Stop before the sender resumes from its initial RTCP wait.
    await f.stop();
    await started;
    assert.deepEqual(received, reports);
    assert.equal(video.listenerCount('message'), 0);
    assert.equal(f.log.error.mock.callCount(), 0);
});

test('STOP while resolving the source address cancels PREPARE before binding', async t => {
    const f = fixture(t);
    const pending = f.prepare();
    await f.stop();
    await assert.rejects(pending, /cancelled/);
    assert.equal(f.sockets.size, 0);
});

test('STOP during bind settles PREPARE even without a listening event', { timeout: 1000 }, async t => {
    const f = fixture(t, () => {});
    const pending = f.prepare();
    await tick();
    assert.equal(f.sockets.size, 2);
    await f.stop();
    await assert.rejects(pending, /cancelled/);
    assert.equal(f.sockets.size, 0);
});

test('a failed bind closes both return sockets', async t => {
    let count = 0;
    const f = fixture(t, socket => queueMicrotask(() => {
        if (++count === 2)
            socket.emit('error', new Error('bind failed'));
        else
            socket.emit('listening');
    }));
    await assert.rejects(f.prepare(), /bind failed/);
    assert.equal(f.sockets.size, 0);
});

test('replacing pending and prepared sessions releases only the old sockets', async t => {
    const f = fixture(t);
    await Promise.all([assert.rejects(f.prepare(), /cancelled/), f.prepare()]);
    const old = [...f.sockets];
    await f.prepare();
    assert.equal(f.sockets.size, 2);
    assert.ok(old.every(socket => !f.sockets.has(socket)));
    old[0].emit('error', new Error('late socket error'));
    assert.equal(f.sockets.size, 2);
    await f.stop();
    assert.equal(f.sockets.size, 0);
});

test('a socket error after PREPARE closes both ports', async t => {
    const f = fixture(t);
    await f.prepare();
    const [, audio] = f.sockets;
    audio.emit('error', new Error('socket failed'));
    assert.equal(f.log.error.mock.callCount(), 1);
    assert.equal(f.sockets.size, 0);
});

test('STOP during START avoids opening a camera stream', async t => {
    const f = fixture(t);
    await f.prepare();
    const started = f.start();
    await f.stop();
    f.finish();
    await started;
    assert.equal(f.getVideoStream.mock.callCount(), 0);
    assert.equal(f.sockets.size, 0);
});
