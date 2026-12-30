'use strict';

const RouteMotion = (() => {
    // Local tangent plane at Guelph. A single scale keeps speed independent of map zoom.
    const north = 111195;
    const east = north * Math.cos(43.54 * Math.PI / 180);
    const distance = (a, b) => Math.hypot((b[0] - a[0]) * north, (b[1] - a[1]) * east);
    const gps = bus => [bus.position.latitude, bus.position.longitude];
    const valid = p => Array.isArray(p) && Number.isFinite(p[0]) && Math.abs(p[0]) <= 90 &&
        Number.isFinite(p[1]) && Math.abs(p[1]) <= 180;

    function prepare(vertices) {
        if (!Array.isArray(vertices) || vertices.length < 2) return null;
        const points = [], lengths = [], angles = [];
        let length = 0;
        for (const point of vertices) {
            if (!valid(point)) return null;
            if (points.length) {
                const last = points[points.length - 1];
                const gap = distance(last, point);
                if (gap < 0.001) continue;
                length += gap;
                const radians = Math.atan2((point[1] - last[1]) * east, (point[0] - last[0]) * north);
                angles.push((radians * 180 / Math.PI + 360) % 360);
            }
            lengths.push(length);
            points.push(point);
        }
        return length ? {points, lengths, length, angles} : null;
    }

    // Keep several local projections: the closest point alone is ambiguous on a loop.
    function candidates(route, point, bearing) {
        const matches = [];
        let nearest = Infinity;
        for (let i = 0; i < route.angles.length; i++) {
            const a = route.points[i], b = route.points[i + 1];
            const x = (point[1] - a[1]) * east, y = (point[0] - a[0]) * north;
            const dx = (b[1] - a[1]) * east, dy = (b[0] - a[0]) * north;
            const t = Math.max(0, Math.min(1, (x * dx + y * dy) / (dx * dx + dy * dy)));
            const offset = Math.hypot(x - t * dx, y - t * dy);
            if (offset > 28) continue;
            nearest = Math.min(nearest, offset);
            const along = route.lengths[i] + t * (route.lengths[i + 1] - route.lengths[i]);
            const turn = Number.isFinite(bearing) ? 1 - Math.cos((route.angles[i] - bearing) * Math.PI / 180) : 0;
            matches.push({i, along, offset, score: offset + 3 * turn});
        }
        return matches.filter(m => m.offset <= nearest + 6);
    }

    function plan(route, from, to, now) {
        if (!route || !from.shapeId || from.shapeId !== to.shapeId || !from.tripId ||
            from.tripId !== to.tripId || from.vehicleId !== to.vehicleId ||
            !Number.isFinite(from.observedAt) || !Number.isFinite(to.observedAt)) return null;
        const seconds = to.observedAt - from.observedAt;
        // Allow one second of timestamp jitter on a 30-second heartbeat.
        if (seconds <= 0 || seconds > 31 || from.observedAt < now - 60 || to.observedAt > now + 5) return null;
        const start = gps(from), end = gps(to);
        const direct = distance(start, end);
        const limit = Math.min(650, seconds * 28 + 15, direct * 2.25 + 12);
        if (direct < 2 || direct > limit) return null;
        const starts = candidates(route, start, from.position.bearing);
        const ends = candidates(route, end, to.position.bearing);
        let best = null;
        for (const a of starts) {
            for (const b of ends) {
                const travel = b.along - a.along;
                if (travel < direct * 0.55 || travel > limit ||
                    a.offset + b.offset > direct + 9) continue;
                const score = a.score + b.score + Math.abs(travel - direct) * 0.12;
                if (!best || score < best.score) best = {a, b, score};
            }
        }
        if (!best) return null;
        // Leave GPS anchors untouched. Include every intervening vertex in GTFS sequence.
        const middle = route.points.slice(best.a.i + 1, best.b.i + 1);
        const path = prepare([start, ...middle, end]);
        return path && path.length <= limit ? path : null;
    }

    function sample(path, fraction) {
        const progress = Math.min(1, Math.max(0, fraction));
        const target = progress * path.length;
        let index = 0;
        while (index + 1 < path.angles.length && path.lengths[index + 1] <= target) index++;
        const a = path.points[index], b = path.points[index + 1];
        const t = (target - path.lengths[index]) / (path.lengths[index + 1] - path.lengths[index]);
        const point = progress === 1 ? b : [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
        return {point, angle: path.angles[index], index, done: progress === 1};
    }

    function frameAt(motion, now) {
        const t = Math.max(0, Math.min(1, (now - motion.started) / motion.duration));
        return sample(motion.path, motion.catchUp ? t + 0.5 * t * (1 - t) : t);
    }

    function advance(previous, route, from, to, serverTime, now) {
        // A repeated poll is not a new observation. Keep the original deadline.
        if (from.observedAt === to.observedAt && from.shapeId === to.shapeId &&
            from.tripId === to.tripId && from.vehicleId === to.vehicleId &&
            from.position.latitude === to.position.latitude && from.position.longitude === to.position.longitude) {
            return previous;
        }
        let path = plan(route, from, to, serverTime);
        if (!path) return null;
        if (previous && now < previous.started + previous.duration) {
            // Retarget from the exact displayed position, keeping untravelled turns.
            const frame = frameAt(previous, now);
            const tail = previous.path.points.slice(frame.index + 1);
            path = prepare([frame.point, ...tail, ...path.points.slice(1)]);
            if (!path || path.length > 650) return null;
        }
        const seconds = to.observedAt - from.observedAt;
        const catchUp = seconds > 10;
        const duration = catchUp ? Math.max(3000, Math.min(5000, Math.round(path.length * 20))) :
            Math.min(6000, seconds * 1000);
        return {path, started: now, duration, catchUp};
    }

    return {distance, gps, prepare, plan, sample, frameAt, advance};
})();

if (typeof module !== 'undefined') module.exports = RouteMotion;
