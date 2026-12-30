'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const motion = require('../public/route-motion');

const point = (x, y) => [43.54 + y / 111195, -80.24 + x / (111195 * Math.cos(43.54 * Math.PI / 180))];
function bus(x, y, observedAt, bearing) {
    const [latitude, longitude] = point(x, y);
    return {vehicleId: '981', tripId: '333', shapeId: '56', observedAt, position: {latitude, longitude, bearing}};
}
const prepare = (...points) => motion.prepare(points.map(([x, y]) => point(x, y)));
const near = (a, b) => assert.ok(motion.distance(a, b) < 0.001);
const corner = prepare([0, 0], [60, 0], [60, 20], [60, 40]);
const start = bus(0, 0, 100, 90), end = bus(60, 40, 105, 0);

test('each bus uses its own observation gap on the first pair and never extrapolates', () => {
    for (const seconds of [4, 5, 6, 7, 8, 9, 10]) {
        const fix = {...end, observedAt: 100 + seconds};
        const {path, duration} = motion.advance(null, corner, start, fix, 111, 500);
        assert.equal(duration, Math.min(6000, seconds * 1000));
        assert.deepEqual(motion.sample(path, -1).point, motion.gps(start));
        assert.equal(motion.sample(path, (duration - 1) / duration).done, false);
        for (const elapsed of [duration, duration + 100, 120000]) {
            const frame = motion.sample(path, elapsed / duration);
            assert.equal(frame.done, true);
            assert.deepEqual(frame.point, motion.gps(end));
        }
    }
    for (const seconds of [1, 2, 3]) {
        const short = bus(12, 0, 100 + seconds);
        assert.equal(motion.advance(null, corner, start, short, 105, 500).duration, seconds * 1000);
    }
    assert.equal(motion.advance(null, corner, start, {...end, observedAt: 132}, 132, 500), null);
});

test('11 through 31 seconds catch up along all bends and ease into the confirmed endpoint', () => {
    for (const gap of [11, 30, 31]) {
        const fix = {...end, observedAt: 100 + gap};
        const move = motion.advance(null, corner, start, fix, fix.observedAt, 500);
        assert.equal(move.catchUp, true);
        assert.equal(move.duration, 3000);
        assert.deepEqual(move.path.points, corner.points);
        near(motion.frameAt(move, 500).point, point(0, 0));
        near(motion.frameAt(move, 2000).point, point(60, 2.5));
        near(motion.frameAt(move, 3200).point, point(60, 34.5));
        assert.deepEqual(motion.frameAt(move, 3500).point, motion.gps(fix));
        assert.equal(motion.advance(move, corner, fix, fix, fix.observedAt, 650), move);
        assert.equal(motion.advance(move, corner, fix, {...fix, observedAt: fix.observedAt + 1}, fix.observedAt + 1, 700), null);
    }
});

test('catch-up duration is clamped for short and long confirmed movements', () => {
    const route = prepare([0, 0], [400, 0]);
    for (const [metres, duration] of [[8, 3000], [150, 3000], [200, 4000], [250, 5000], [300, 5000]]) {
        assert.equal(motion.advance(null, route, start, bus(metres, 0, 130), 130, 500).duration, duration);
    }
    assert.equal(motion.advance(null, route, start, bus(100, 50, 130), 130, 500), null);
});

test('interrupting a catch-up preserves eased progress and remaining turns', () => {
    const route = prepare([0, 0], [60, 0], [60, 20], [60, 40], [100, 40], [100, 60]);
    const fix = {...end, observedAt: 130};
    const first = motion.advance(null, route, start, fix, 130, 500);
    const next = motion.advance(first, route, fix, bus(100, 60, 135), 135, 2000);
    near(next.path.points[0], point(60, 2.5));
    assert.equal(next.started, 2000);
    assert.deepEqual(next.path.points.slice(1), route.points.slice(2));
    assert.equal(next.catchUp, false);
    assert.equal(next.duration, 5000);
});

test('duplicate polling does not restart a capped motion; a newer stationary fix stops it', () => {
    const fix = {...end, observedAt: 110};
    const first = motion.advance(null, corner, start, fix, 110, 500);
    const duplicate = motion.advance(first, corner, fix, {...fix}, 115, 5500);
    assert.equal(duplicate, first);
    assert.equal(duplicate.started + duplicate.duration, 6500);
    const stopped = {...fix, observedAt: 115, position: {...fix.position, speed: 14}};
    assert.equal(motion.advance(first, corner, fix, stopped, 115, 5500), null);
    assert.equal(motion.advance(null, corner, fix, fix, 115, 5500), null);
});

test('interpolation follows corners at constant distance per second with the heading of the current leg', () => {
    const path = motion.plan(corner, start, end, 106);
    assert.deepEqual(path.points, corner.points);
    near(motion.sample(path, 0.50).point, point(50, 0));
    near(motion.sample(path, 0.60).point, point(60, 0));
    near(motion.sample(path, 0.75).point, point(60, 15));
    assert.equal(motion.sample(path, 0.3).angle, 90);
    assert.equal(motion.sample(path, 0.8).angle, 0);
    assert.deepEqual(motion.sample(path, 1).point, motion.gps(end));
    assert.equal(motion.sample(path, 2).done, true);
});

test('reported endpoints remain exact when GPS is offset slightly from the shape', () => {
    const from = bus(8, -3, 100), to = bus(64, 33, 105);
    const path = motion.plan(corner, from, to, 105);
    assert.deepEqual(path.points, [motion.gps(from), point(60, 0), point(60, 20), motion.gps(to)]);
    assert.deepEqual(motion.sample(path, 0).point, motion.gps(from));
});

test('a loop with outbound and inbound segments uses only the short forward section', () => {
    const loop = prepare([0, 0], [45, 0], [500, 0], [500, 4], [40, 4], [0, 4]);
    const path = motion.plan(loop, bus(60, 1, 100, 270), bus(20, 3, 105, 270), 105);
    assert.deepEqual(path.points, [point(60, 1), point(40, 4), point(20, 3)]);
    assert.ok(path.length < 42);
});

test('a doubled-back route must not trace an implausible detour or short-cut it', () => {
    const loop = prepare([0, 0], [600, 0], [600, 22], [0, 22]);
    assert.equal(motion.plan(loop, bus(50, 0, 100), bus(55, 22, 110), 110), null);
    assert.equal(motion.plan(corner, bus(54, 0, 100), bus(12, 0, 105), 105), null);
    assert.equal(motion.plan(corner, bus(20, -40, 100), bus(50, -40, 105), 105), null);
});

test('malformed shapes, duplicate observations, gaps, wrong trips and stale fixes snap', () => {
    assert.equal(motion.prepare([[NaN, 0], [1, 2]]), null);
    assert.equal(motion.prepare([point(0, 0), point(0, 0)]), null);
    assert.equal(motion.plan(null, start, end, 105), null);
    assert.equal(motion.plan(corner, start, {...start, observedAt: 105}, 105), null);
    for (const changes of [{observedAt: null}, {observedAt: 100}, {observedAt: 99}, {observedAt: 145},
        {tripId: 'other'}, {shapeId: 'other'}, {vehicleId: 'other'}]) {
        assert.equal(motion.plan(corner, start, {...end, ...changes}, 145), null);
    }
    assert.equal(motion.plan(corner, start, end, 171), null);
    assert.equal(motion.plan(corner, start, end, 90), null);
    assert.equal(motion.plan(prepare([0, 0], [500, 0]), start, bus(470, 0, 105), 105), null);
});

test('an early update starts at the current position and finishes all remaining bends', () => {
    const route = prepare([0, 0], [60, 0], [60, 20], [60, 40], [100, 40], [100, 60]);
    const fix = {...end, observedAt: 110};
    const next = bus(100, 60, 115);
    const first = motion.advance(null, route, start, fix, 110, 500);
    const midway = motion.advance(first, route, fix, next, 115, 3500);
    near(midway.path.points[0], point(50, 0));
    assert.deepEqual(midway.path.points.slice(1), route.points.slice(1));
    assert.equal(midway.started, 3500);
    assert.equal(midway.duration, 5000);
    assert.equal(motion.advance(first, route, fix, {...next, observedAt: 142}, 142, 5500), null);
});
