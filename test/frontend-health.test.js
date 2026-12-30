'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const health = require('../public/feed-health');
const unix = 1798637801;
const received = 2300;
const warning = 'Possible data error';

function response(ages, overrides = {}) {
    return {
        serverTime: unix,
        feedTime: unix,
        serviceExpected: true,
        invalidCount: 0,
        positions: ages.map(seconds => ({
            position: {latitude: 43.54, longitude: -80.24},
            observedAt: seconds == null ? null : unix - seconds
        })),
        ...overrides
    };
}

function status(ages, overrides, elapsed = 0) {
    return health.status(health.read(response(ages, overrides), received), false, received + elapsed);
}

test('clock advances monotonically between polls and repeated observations expire', () => {
    assert.equal(health.status(null, false, received), 'Checking positions');
    const original = response([0, 0]);
    for (const delta of [0, 5, 10, 90, 95]) {
        const repeated = health.read({...original, serverTime: unix + delta}, received + delta * 1000);
        assert.equal(health.status(repeated, false, received + delta * 1000), delta <= 90 ? 'Live' : warning);
    }
    assert.equal(status([90], {}, 999), 'Live');
    assert.equal(status([90], {}, 1000), warning);
    assert.equal(health.age(null, unix), null);
    assert.equal(health.age(unix - 125, unix), 125);
    assert.equal(health.age(unix + 5, unix), 0);
    assert.equal(health.age(unix + 6, unix), null);
});

test('replaying an entire response does not reset the time anchor', () => {
    const cached = response([0]);
    let feed = health.read(cached, received);
    for (let seconds = 5; seconds <= 120; seconds += 5) {
        const now = received + seconds * 1000;
        feed = health.read(cached, now, feed);
        assert.equal(health.now(feed, now), unix + seconds);
        assert.equal(health.status(feed, false, now), seconds > 90 ? warning : 'Live');
    }
    const older = health.read({...cached, serverTime: unix - 30}, received + 121000, feed);
    assert.equal(health.status(older, false, received + 121000), warning);
    const recovered = health.read({...cached, serverTime: unix + 125, feedTime: unix + 125,
        positions: [{...cached.positions[0], observedAt: unix + 123}]}, received + 125000, older);
    assert.equal(health.status(recovered, false, received + 125000), 'Live');
});

test('header must be current when present, but cannot make old vehicles live', () => {
    assert.equal(status([1], {feedTime: unix - 90}), 'Live');
    assert.equal(status([1], {feedTime: unix - 91}), warning);
    assert.equal(status([1], {feedTime: unix + 6}), warning);
    assert.equal(status([1], {feedTime: 0}), warning);
    assert.equal(status([1], {feedTime: null}), 'Live');
    assert.equal(status([91], {feedTime: null}), warning);
    assert.equal(status([91, 93, 1]), warning);
});

test('a strict majority of fresh vehicles tolerates isolated outliers', () => {
    for (const outlier of [null, -60, 600]) {
        assert.equal(status([2, 3, outlier]), 'Live');
        assert.equal(status([2, outlier]), warning);
    }
    assert.equal(status([0, 5], {invalidCount: 1}), 'Live');
    assert.equal(status([0, 5], {invalidCount: 2}), warning);
});

test('no-service is neutral only when confirmed by schedule and no vehicle is current', () => {
    assert.equal(status([]), warning);
    assert.equal(status([], {serviceExpected: null}), warning);
    assert.equal(status([], {serviceExpected: false}), 'No scheduled service');
    assert.equal(status([500], {serviceExpected: false}), 'No scheduled service');
    assert.equal(status([5], {serviceExpected: false}), 'Live');
    assert.equal(status([5], {serviceExpected: null}), 'Live');
});

test('malformed envelopes fail closed; bad coordinates are excluded and count against freshness', () => {
    for (const bad of [null, [], {}, response([], {invalidCount: -1}), response([], {serverTime: null}),
        response([], {serviceExpected: 'no'}), response([], {positions: {}})]) {
        assert.throws(() => health.read(bad, received));
    }
    const mixed = response([0]);
    mixed.positions.push(null, {position: {latitude: 91, longitude: 0}}, {position: {latitude: 0, longitude: 0}});
    const result = health.read(mixed, received);
    assert.equal(result.positions.length, 1);
    assert.equal(result.invalidCount, 3);
    assert.equal(health.status(result, false, received), warning);
});

test('request failure overrides recent positions until a successful recovery', () => {
    const previous = health.read(response([10]), received);
    assert.equal(health.status(null, true, received), warning);
    assert.equal(health.status(previous, true, received + 5000), warning);
    assert.equal(health.now(previous, received + 5000), unix + 5);
    const recovered = health.read(response([12], {serverTime: unix + 10}), received + 10000);
    assert.equal(health.status(recovered, false, received + 10000), 'Live');
});
