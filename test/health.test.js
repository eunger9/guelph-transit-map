const test = require('node:test');
const assert = require('node:assert/strict');
const { app, BuildSchedule, ServiceExpected, ParseVehicleFeed, CurrentPredictions, ParseAlerts } = require('../app');
const FeedMessage = require('protobufjs').loadSync('gtfs-realtime.proto').lookupType('transit_realtime.FeedMessage');
const header = { gtfsRealtimeVersion: '2.0', timestamp: 3000 };
const vehicle = { vehicle: { id: '42' }, timestamp: 2900, position: { latitude: 43.5, longitude: -80.2 } };

test('Toronto service windows include gaps, overnight trips, holiday additions/removals and expiry', () =>
{
    const schedule = BuildSchedule(
        [{ trip_id: 'a', service_id: 'regular' }, { trip_id: 'b', service_id: 'holiday' }],
        [
            { trip_id: 'a', departure_time: '23:00:00' }, { trip_id: 'a', arrival_time: '25:15:00' },
            { trip_id: 'b', departure_time: ' 8:30:00' }, { trip_id: 'b', arrival_time: '10:00:00' }
        ],
        [{ service_id: 'regular', start_date: '20261201', end_date: '20261231', wednesday: '1', thursday: '1' }],
        [
            { service_id: 'regular', date: '20261231', exception_type: '2' },
            { service_id: 'holiday', date: '20261231', exception_type: '1' }
        ]);
    const check = local => ServiceExpected(schedule, Date.parse(local + '-05:00') / 1000);
    assert.equal(check('2026-12-30T22:59'), false);
    assert.equal(check('2026-12-30T23:00'), true);
    assert.equal(check('2026-12-31T01:15'), true);
    assert.equal(check('2026-12-31T01:16'), false);
    assert.equal(check('2026-12-31T09:00'), true);
    assert.equal(check('2026-12-31T23:15'), false);
    assert.equal(check('2027-01-01T00:01'), null);
    assert.equal(ServiceExpected(null, 0), null);
});

test('invalid coordinates counted, deletions ignored, newest valid observation wins', () =>
{
    const result = ParseVehicleFeed({ header, entity: [
        { vehicle }, { vehicle: { ...vehicle, timestamp: 2950 } }, { vehicle },
        { isDeleted: true }, {}, { vehicle: { position: { latitude: NaN, longitude: 0 } } },
        { vehicle: { position: { latitude: 0, longitude: 0 } } },
        { vehicle: { position: { latitude: 91, longitude: 182 } } },
        { vehicle: { position: { latitude: -80.2, longitude: 43.5 } } },
        { vehicle: { position: { latitude: 43.5, longitude: 0 } } }
    ] });
    assert.equal(result.invalidCount, 6);
    assert.equal(result.positions.length, 1);
    assert.equal(result.positions[0].observedAt, 2950);
    assert.throws(() => ParseVehicleFeed({ header, entity: [{}] }));
    assert.throws(() => ParseVehicleFeed({}));
    assert.deepEqual(ParseVehicleFeed({ header: { gtfsRealtimeVersion: '2.0' } }),
        { positions: [], invalidCount: 0, feedTime: null });
});

test('health and legacy routes share cached protobuf, but server time advances', async t =>
{
    const request = global.fetch;
    const server = app.listen(0, '127.0.0.1');
    t.after(() => server.close());
    await require('node:events').once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port + '/bus-positions';
    let now = 3001000;
    t.mock.method(Date, 'now', () => now);
    t.mock.method(performance, 'now', () => now);
    const upstream = t.mock.method(global, 'fetch', async () =>
        new Response(FeedMessage.encode({ header, entity: [{ id: '1', vehicle }] }).finish()));
    const positions = await (await request(url)).json();
    assert.equal(positions[0].observedAt, 2900);
    for (const serverTime of [3001, 3003])
    {
        now = serverTime * 1000;
        const result = await (await request(url + '?health=1')).json();
        assert.deepEqual(result, { positions, feedTime: 3000, serverTime, serviceExpected: null, invalidCount: 0 });
    }
    assert.equal(upstream.mock.callCount(), 1);
});

test('prediction age checked against clock even for cached feeds', () =>
{
    assert.throws(() => CurrentPredictions([], 1000, 1091));
    assert.throws(() => CurrentPredictions([{ timestamp: 800 }], 1000, 1000));
    assert.deepEqual(CurrentPredictions([{ timestamp: 909 }, { timestamp: 910 }], 1000, 1000), [{ timestamp: 910 }]);
});

test('incomplete alerts do not suppress later service messages', () =>
{
    const translation = text => ({ translation: [{ text }] });
    const result = ParseAlerts([
        { alert: {} }, { alert: { descriptionText: translation('Detour') } },
        { alert: { ttsDescriptionText: translation('.'), descriptionText: translation('Stop\nclosed') } },
        { alert: { headerText: translation('Later message'), effect: 'NO_SERVICE' } }
    ]);
    assert.deepEqual(result.map(item => item.descriptionText), ['Detour', 'Stop closed', 'Later message']);
    assert.equal(result[0].activePeriod.end, null);
    assert.equal(result[2].alertType, 'NO SERVICE');
});
