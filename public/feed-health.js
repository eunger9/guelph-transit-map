'use strict';

// Keep feed time independent of the phone's timezone and clock settings.
const FeedHealth = (() => {
    const maxAge = 90;
    const futureTolerance = 5;

    function read(data, receivedAt, previous = null) {
        if (!Array.isArray(data?.positions) || !Number.isSafeInteger(data.serverTime) || data.serverTime <= 0 ||
            ![true, false, null].includes(data.serviceExpected) ||
            !Number.isSafeInteger(data.invalidCount) || data.invalidCount < 0) {
            throw new Error('Invalid position response');
        }
        const positions = data.positions.filter(bus => {
            const position = bus?.position;
            return Number.isFinite(position?.latitude) && Math.abs(position.latitude) <= 90 &&
                Number.isFinite(position.longitude) && Math.abs(position.longitude) <= 180 &&
                (position.latitude !== 0 || position.longitude !== 0) &&
                (bus.vehicleLabel == null || typeof bus.vehicleLabel === 'string');
        });
        // A replayed response cannot turn back the last known server clock.
        const anchor = previous && data.serverTime <= previous.serverTime ?
            {serverTime: previous.serverTime, receivedAt: previous.receivedAt} : {serverTime: data.serverTime, receivedAt};
        return {...data, ...anchor, positions, invalidCount: data.invalidCount + data.positions.length - positions.length};
    }

    function now(feed, monotonicTime) {
        return feed.serverTime + Math.max(0, Math.floor((monotonicTime - feed.receivedAt) / 1000));
    }

    function age(timestamp, currentTime) {
        if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || timestamp > currentTime + futureTolerance) return null;
        return Math.max(0, currentTime - timestamp);
    }

    function status(feed, failed, monotonicTime) {
        if (failed) return 'Possible data error';
        if (!feed) return 'Checking positions';
        const currentTime = now(feed, monotonicTime);
        const fresh = time => (age(time, currentTime) ?? Infinity) <= maxAge;
        const count = feed.positions.filter(bus => fresh(bus.observedAt)).length;
        if (!count && feed.serviceExpected === false) return 'No scheduled service';
        // A single outlier should not discredit an otherwise current feed.
        const majority = count > (feed.positions.length + feed.invalidCount) / 2;
        if (!majority || (feed.feedTime != null && !fresh(feed.feedTime))) return 'Possible data error';
        return 'Live';
    }

    return {read, now, age, status};
})();

if (typeof module !== 'undefined') module.exports = FeedHealth;
