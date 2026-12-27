// Run with npx tsx --test test/requests.test.cjs
const assert = require('node:assert/strict');
const { mock, test } = require('node:test');
const fs = require('node:fs');
const { setImmediate: tick } = require('node:timers/promises');

const storage = new Map();
exports.getScryptedStatic = () => ({
    systemManager: {},
    deviceManager: {
        getDeviceStorage: () => ({
            getItem: key => storage.get(key),
            setItem: (key, value) => storage.set(key, value),
        }),
        getDeviceState: () => ({}),
        getDeviceConsole: () => ({ error() {} }),
        onDeviceEvent() {},
    },
});
process.env.SCRYPTED_SDK_CJS_MODULE = __filename;
// The SDK normally reads this manifest from the plugin bundle.
const read = fs.readFileSync;
const files = mock.method(fs, 'readFileSync', (file, ...args) =>
    file === '../sdk.json' ? Buffer.from('{}') : read(file, ...args));
require('@scrypted/sdk');
files.mock.restore();
const { OnvifCameraAPI } = require('../src/onvif-api');
const Provider = require('../src/main').default;

function makeCamera() {
    storage.clear();
    const device = Provider.prototype.createCamera.call({ getInterfaces: () => [], updateDevice() {} }, 'test');
    device.listenLoop = () => {};
    return device;
}

test('overlapping requests use a single client, retrying after a failed connection', async () => {
    const camera = makeCamera();
    let calls = 0;
    const client = {};
    camera.createClient = async () => {
        if (++calls === 1)
            throw Error('offline');
        return client;
    };
    await Promise.all([camera.getClient(), camera.getClient()].map(p => assert.rejects(p, /offline/)));
    assert.equal(calls, 1);
    for (const result of await Promise.all([camera.getClient(), camera.getClient()]))
        assert.equal(result, client);
    assert.equal(calls, 2);
});

test('settings changes isolate late client failures, stream options and metadata', async () => {
    const camera = makeCamera();
    const seen = [];
    let fail;
    const oldClient = new Promise((_, reject) => fail = reject);
    let finishFirst;
    const firstInfo = new Promise(resolve => finishFirst = resolve);
    camera.createClient = async () => {
        const ip = storage.get('ip');
        seen.push(ip);
        if (!ip)
            return oldClient;
        return {
            getDeviceInformation: () => ip === 'first' ? firstInfo : Promise.resolve({ model: ip }),
            getProfiles: () => [{ $: { token: ip }, videoEncoderConfiguration: { encoding: 'H264' } }],
            getStreamUrl: () => 'rtsp://' + ip,
        };
    };
    const oldOptions = camera.getVideoStreamOptions();
    await camera.putSetting('ip', 'first');
    await tick();
    await camera.putSetting('ip', 'second');
    const fresh = await camera.getVideoStreamOptions();
    assert.equal(fresh[0].id, 'second');
    finishFirst({ model: 'old' });
    fail(Error('late failure'));
    assert.equal(await oldOptions, undefined);
    await tick();
    assert.equal(camera.info.model, 'second');
    assert.equal(await camera.getVideoStreamOptions(), fresh);
    assert.deepEqual(seen, [undefined, 'first', 'second']);
});

test('an older stream lookup cannot clear the pending lookup for new settings', async () => {
    const camera = makeCamera();
    const lookups = [];
    camera.getConstructedVideoStreamOptions = () => new Promise(resolve => lookups.push(resolve));
    const old = camera.getVideoStreamOptions();
    await camera.putSetting('username', 'new');
    const current = camera.getVideoStreamOptions();
    lookups[0]([]);
    await old;
    const other = camera.getVideoStreamOptions();
    const count = lookups.length;
    for (const resolve of lookups.slice(1))
        resolve([{ id: 'new' }]);
    assert.equal(count, 2);
    assert.equal(await current, await other);
});

test('encoder edits are private until applied and a failed update refreshes cached options', async () => {
    const camera = makeCamera();
    let encoding = 'H264';
    let finish;
    const blocked = new Promise(resolve => finish = resolve);
    const client = new OnvifCameraAPI({
        getProfiles: cb => cb(null, [{
            $: { token: 'main' }, videoEncoderConfiguration: { $: { token: 'video' }, encoding },
        }]),
        getStreamUri: (_, cb) => cb(null, { uri: 'rtsp://example.invalid/' + encoding }),
        getSnapshotUri: (_, cb) => cb(null, { uri: 'http://example.invalid/' + encoding }),
    });
    client.canConfigureEncoding = async () => true;
    client.request = async ({ url }) => ({ body: url });
    client.getVideoEncoderConfigurationOptions = async () => ({});
    client.setVideoEncoderConfiguration = async vc => {
        await blocked;
        encoding = vc.encoding;
    };
    camera.createClient = async () => client;
    const applying = camera.setVideoStreamOptions({ id: 'main', video: { codec: 'h265' } });
    await tick();
    assert.equal((await camera.getVideoStreamOptions())[0].video.codec, 'h264');
    assert.equal(await client.jpegSnapshot(), 'http://example.invalid/H264');
    finish();
    await applying;
    const [stream] = await camera.getVideoStreamOptions();
    assert.equal(stream.video.codec, 'h265');
    assert.equal(stream.url, 'rtsp://example.invalid/H265');
    assert.equal(await client.jpegSnapshot(), 'http://example.invalid/H265');

    // The camera applied the change but the follow-up query failed.
    client.getVideoEncoderConfigurationOptions = async () => { throw Error('timeout'); };
    await assert.rejects(camera.setVideoStreamOptions({ id: 'main', video: { codec: 'h264' } }), /timeout/);
    assert.equal((await camera.getVideoStreamOptions())[0].video.codec, 'h264');
});

test('use the initial ONVIF profiles only until the first invalidation', async () => {
    const callbacks = [];
    const profiles = [{ $: { token: 'original' } }];
    const api = new OnvifCameraAPI({ profiles, getProfiles: cb => callbacks.push(cb) });
    const initial = api.getProfiles();
    assert.equal(callbacks.length, 0);
    assert.equal(await initial, profiles);
    api.invalidateProfiles();
    const stale = api.getProfiles();
    api.invalidateProfiles();
    const current = api.getProfiles();
    callbacks[0](Error('expired'));
    await assert.rejects(stale, /expired/);
    callbacks[1](null, [{ $: { token: 'new' } }]);
    await current;
    assert.equal(await api.getMainProfileToken(), 'new');
    assert.equal(callbacks.length, 2);
});

test('empty profiles retry and an old URI failure cannot evict a replacement', async () => {
    let reads = 0;
    const requests = [];
    const api = new OnvifCameraAPI({
        profiles: [],
        getProfiles: cb => cb(null, ++reads === 1 ? [] : [{ $: { token: 'main' } }]),
        getStreamUri: (_, cb) => requests.push(cb),
    });
    await assert.rejects(api.getProfiles(), /no profiles/);
    assert.equal(await api.getMainProfileToken(), 'main');
    const stale = api.getStreamUrl('main');
    api.invalidateProfiles();
    const current = api.getStreamUrl('main');
    requests[0](Error('expired'));
    await assert.rejects(stale, /expired/);
    requests[1](null, { uri: 'rtsp://current' });
    assert.equal(await current, 'rtsp://current');
    const cached = api.getStreamUrl('main');
    assert.equal(requests.length, 2);
    assert.equal(await cached, 'rtsp://current');
});

test('share URI requests by operation and profile, preserving fresh images and individual timeouts', async () => {
    let rtsp = 0, snapshots = 0, infos = 0;
    const profiles = [{ $: { token: 'main' } }];
    const api = new OnvifCameraAPI({
        profiles,
        getProfiles: cb => cb(null, profiles),
        getStreamUri({ profileToken }, cb) {
            rtsp++;
            setImmediate(cb, null, { uri: 'rtsp://' + profileToken });
        },
        getSnapshotUri({ profileToken }, cb) {
            snapshots++;
            setImmediate(cb, null, { uri: 'http://' + profileToken });
        },
        getDeviceInformation(cb) { setImmediate(cb, null, ++infos); },
    });
    api.request = async ({ url, timeout }) => ({ body: url + '/' + timeout });
    const results = await Promise.all([
        api.getStreamUrl('main'), api.getStreamUrl(), api.getStreamUrl('sub'),
        api.jpegSnapshot('main', 100), api.jpegSnapshot(undefined, 200),
        api.getDeviceInformation(), api.getDeviceInformation(),
    ]);
    assert.equal(rtsp, 2);
    assert.equal(snapshots, 1);
    assert.deepEqual(results, ['rtsp://main', 'rtsp://main', 'rtsp://sub', 'http://main/100', 'http://main/200', 1, 1]);
    assert.equal(await api.getDeviceInformation(), 2);
    assert.equal(await api.jpegSnapshot('main', 300), 'http://main/300');
    assert.equal(snapshots, 1);
});

test('transient failures retry and an unsupported snapshot URI retains the video fallback', async () => {
    let snapshots = 0, streams = 0;
    const api = new OnvifCameraAPI({
        getStreamUri(_, cb) { ++streams === 1 ? cb(Error('offline')) : cb(null, { uri: 'rtsp://main' }); },
        getSnapshotUri(_, cb) { cb(Error(++snapshots === 1 ? 'offline' : 'ActionNotSupported')); },
    });
    await assert.rejects(api.getStreamUrl('main'), /offline/);
    await assert.rejects(api.jpegSnapshot('main'), /offline/);
    assert.equal(await api.getStreamUrl('main'), 'rtsp://main');
    assert.equal(await api.jpegSnapshot('main'), undefined);
    assert.equal(await api.jpegSnapshot('main'), undefined);
    assert.equal(snapshots, 2);
});
