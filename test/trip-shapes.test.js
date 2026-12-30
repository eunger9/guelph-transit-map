const test = require('node:test');
const assert = require('node:assert/strict');
const { app, InstallSchedule, GetVehiclePosition } = require('../app');

test('trip shapes are indexed by exact trip, sequence sorted and safely batched', async t =>
{
    const server = app.listen(0, '127.0.0.1');
    t.after(() => server.close());
    await require('node:events').once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port;
    const get = query => fetch(url + '/trip-shapes?' + query);
    assert.equal((await get('ids=123')).status, 503);
    const trips = [
        { trip_id: 'a', route_id: '1', shape_id: '123' },
        { trip_id: 'b', route_id: '1', shape_id: '004' }
    ];
    const points = [
        { shape_id: '123', shape_pt_sequence: '10', shape_pt_lat: '43.525681', shape_pt_lon: '-80.20194' },
        { shape_id: '004', shape_pt_sequence: '3', shape_pt_lat: '43.1', shape_pt_lon: '-80.1' },
        { shape_id: '123', shape_pt_sequence: '2', shape_pt_lat: '43.5', shape_pt_lon: '-80.2' }
    ];
    InstallSchedule([], trips, points, [], [], [], []);
    const bus = tripId => GetVehiclePosition({ trip: { tripId, routeId: '1' } });
    assert.equal(bus('a').shapeId, '123');
    assert.equal(bus('b').shapeId, '004');
    assert.equal(bus('unknown').shapeId, null);
    const response = await get('ids=123%2C004,123,999');
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(await response.json(), {
        '123': [[43.5, -80.2], [43.525681, -80.20194]],
        '004': [[43.1, -80.1]]
    });
    assert.equal((await get('ids=' + Array(100).fill('123').join(','))).status, 200);
    for (const bad of ['', 'ids=', 'ids=1,,2', 'ids=1&ids=2', 'ids=__proto__', 'ids=../1', 'ids=' + Array(101).fill('1').join(',')])
    {
        assert.equal((await get(bad)).status, 400);
    }
    InstallSchedule([], [], [], [], [], [], []);
    assert.equal(bus('a').shapeId, null);
    assert.deepEqual(await (await get('ids=123')).json(), {});
});
