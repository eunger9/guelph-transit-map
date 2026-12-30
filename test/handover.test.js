'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const source = require('node:fs').readFileSync(require.resolve('../public/index.js'), 'utf8');

test('follow keeps vehicle identity through filtered trips, missing reports and delayed stop responses', async () => {
    const calls = [], lines = [];
    const noop = () => {};
    const body = {replaceChildren() { this.textContent = ''; }, append(text) { this.textContent += text; }};
    const dom = {body, title: {}, age: {}, fleet: {}};
    const ctx = {
        performance, artwork: 'abcd', feed: null, reducedMotion: {matches: false}, document: {},
        selected: new Set(['1']), anonymousKeys: new WeakMap(), busMarkers: new Map(),
        orientations: new Map(), busLayer: {removeLayer: noop}, FeedHealth: {age: () => 5},
        routes: new Map(), shapeCache: new Map(['a', 'b'].map(id => [id, {route: {points: id}}])),
        active: null, anonymousSequence: 0, detailVersion: 0, handoverTimer: null,
        followedShape: null, followedColor: null, tripLayer: {clearLayers() { lines.length = 0; }},
        L: {polyline: points => ({addTo: () => lines.push(points)})},
        $: id => dom[id], node: (tag, text) => text, notify: noop, displayAge: noop,
        scheduleFollow: noop, updateCount: noop, refreshIcon: noop, finishMotion: noop, electric: () => false,
        setTimeout(cb, delay) { assert.equal(delay, 90000); return cb; }, clearTimeout: noop,
        closeDetail() { ctx.active = null; ctx.renderBuses(); },
        request: (path, params) => new Promise(resolve => calls.push({params, resolve}))
    };
    const methods = ['busKey', 'assignmentChanged', 'routeKey', 'showHandover', 'waitForBus',
        'renderBuses', 'updateTripLine', 'loadDetail'];
    vm.runInNewContext(methods.map(name =>
        source.match(new RegExp('(?:async )?function ' + name + '\\([\\s\\S]*?\\n}'))[0]).join('\n'), ctx);
    function frame(...rows) {
        ctx.buses = rows;
        ctx.renderBuses({changed: true, animate: true});
    }
    const a = {vehicleId: '2196', vehicleLabel: '196', tripId: 'x', shapeId: 'a',
        routeShortName: '1', tripHeadsign: 'GCS', position: {}};
    const b = {...a, tripId: 'y', shapeId: 'b', routeShortName: '7', tripHeadsign: 'UC'};
    const other = {...b, vehicleId: '2197'};
    frame(a);
    const originalKey = ctx.busKey(a);
    ctx.active = {bus: originalKey};
    ctx.renderBuses();
    const old = ctx.loadDetail();
    assert.equal(lines[0], 'a');
    frame(other, b);
    assert.equal(ctx.busMarkers.size, 1);
    assert.equal(lines[0], 'b');
    const next = ctx.loadDetail();
    assert.equal(dom.title.textContent, 'UC');
    assert.equal(calls[1].params.tripId, 'y');
    calls[1].resolve({nextStops: []});
    await next;
    calls[0].resolve({delaySeconds: 900, nextStops: []});
    await old;
    assert.match(body.textContent, /Next stops/);
    assert.doesNotMatch(body.textContent, /late/);
    frame(other);
    const deadline = ctx.handoverTimer;
    assert.ok(deadline);
    assert.equal(lines.length, 0);
    assert.equal(ctx.busMarkers.size, 0);
    assert.match(body.textContent, /Waiting/);
    frame(other);
    assert.equal(ctx.handoverTimer, deadline);
    frame({...b, tripId: null});
    await ctx.loadDetail();
    assert.equal(calls.length, 2);
    assert.equal(lines.length, 0);
    assert.equal(ctx.handoverTimer, null);
    assert.match(body.textContent, /assignment/);
    frame(b);
    assert.equal(lines[0], 'b');
    assert.equal(ctx.active.bus, originalKey);
    frame(b, a);
    assert.ok(!ctx.busMarkers.has(ctx.active.bus));
    ctx.handoverTimer();
    assert.equal(ctx.active, null);
    assert.deepEqual([...ctx.selected], ['1']);
    const anon = {...a, vehicleId: null};
    frame(anon);
    ctx.active = {bus: ctx.busKey(anon)};
    ctx.renderBuses();
    frame({...anon}, {...anon});
    assert.equal(ctx.active, null);
    assert.equal(ctx.busMarkers.size, 2);
});
