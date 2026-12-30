const test = require('node:test');
const assert = require('node:assert/strict');
const protobuf = require('protobufjs');
const { app, CreateVehicleCache } = require('../app');
const FeedMessage = protobuf.loadSync('gtfs-realtime.proto').lookupType('transit_realtime.FeedMessage');

function PositionFeed(timestamps)
{
    const message = FeedMessage.fromObject({
        header: { gtfsRealtimeVersion: '2.0' },
        entity: timestamps.map((timestamp, index) => ({
            id: String(index),
            vehicle: {
                timestamp,
                position: { latitude: 43.5, longitude: -80.2 },
                vehicle: { id: String(2196 + index), label: String(196 + index) }
            }
        }))
    });
    return new Response(FeedMessage.encode(message).finish());
}

test('100 readers share a request, including slow responses; expiry starts at dispatch', async () =>
{
    let now = 0;
    let calls = 0;
    let release;
    const read = CreateVehicleCache(async () =>
    {
        calls++;
        if (calls === 1)
        {
            await new Promise(resolve => release = resolve);
        }
        return [{ observedAt: 123, generation: calls }];
    }, () => now);
    const requests = Array.from({ length: 100 }, read);
    assert.equal(calls, 1);
    now = 6000;
    assert.equal(read(), requests[0]);
    release();
    const results = await Promise.all(requests);
    assert.ok(results.every(value => value === results[0]));
    assert.equal(calls, 1);
    const next = read();
    now = 8500;
    assert.equal((await next)[0].generation, 2);
    now = 10999;
    assert.equal(read(), next);
    now = 11000;
    assert.equal(calls, 2);
    assert.deepEqual(await read(), [{ observedAt: 123, generation: 3 }]);
});

test('positions preserve observation time across failures, successful refreshes and recovery', async t =>
{
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const request = global.fetch;
    const server = app.listen(0, '127.0.0.1');
    t.after(() => server.close());
    await require('node:events').once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port + '/bus-positions';
    const positions = () => PositionFeed(['1798637736', null, '0', '18446744073709551615']);
    const responses = [
        positions,
        () => { throw new DOMException('timeout', 'TimeoutError'); },
        () => new Response(null, { status: 503 }),
        () => new Response(new Uint8Array([255])),
        () => { throw new Error('offline'); },
        () => PositionFeed([]),
        positions
    ];
    t.mock.method(global, 'fetch', (url, options) =>
    {
        assert.ok(options.signal instanceof AbortSignal);
        return responses.shift()();
    });
    for (const expected of [200, 504, 502, 502, 502, 200, 200])
    {
        const response = await request(url);
        assert.equal(response.status, expected);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assert.equal(response.headers.get('access-control-allow-origin'), '*');
        const data = await response.json();
        const remaining = responses.length;
        now += 4999;
        const repeat = await request(url);
        assert.equal(repeat.status, expected);
        assert.deepEqual(await repeat.json(), data);
        assert.equal(responses.length, remaining);
        now++;
        if (expected !== 200 || responses.length === 1)
        {
            assert.deepEqual(data, []);
            continue;
        }
        assert.deepEqual(data.map(bus => bus.observedAt), [1798637736, null, null, null]);
        assert.equal(data[0].vehicleId, '2196');
        assert.equal(data[0].vehicleLabel, '196');
    }
});
