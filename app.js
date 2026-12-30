const express = require('express');
const protobuf = require("protobufjs");
const { parse } = require('csv-parse/sync');
const unzipper = require('unzipper');

let routes = [];
let trips = [];
let tripsById = new Map();
let shapesById = new Map();
let stops = [];
let stopTimes = [];
let serviceSchedule = null;

const VEHICLE_POSITIONS_MAX_AGE_MS = 5000;
const TRIP_UPDATES_MAX_AGE_MS = 30 * 1000;
const TRIP_UPDATES_TIMEOUT_MS = 10 * 1000;
const MAX_STOP_ARRIVALS = 5;
const MAX_NEXT_STOPS = 5;

let tripUpdates = [];
let tripFeedTime = null;
let tripUpdatesFetchedAt = 0;
let tripUpdatesRequest = null;

let root = protobuf.loadSync('gtfs-realtime.proto');
let FeedMessage = root.lookupType("transit_realtime.FeedMessage");

let DateFormatter = new Intl.DateTimeFormat(
    undefined,
    {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: 'America/Toronto'
    });

let TorontoTimeFormatter = new Intl.DateTimeFormat(
    'en-US',
    {
        timeZone: 'America/Toronto',
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric'
    });

const app = express();

app.get('*', function (req, res, next)
{
    res.set('Access-Control-Allow-Origin', '*');
    next();
});

app.use(express.static('public'));

function FeedErrorStatus(error)
{
    return error.name === 'TimeoutError' || error.name === 'AbortError' ? 504 : 502;
}

async function ReadFeed(url, timeout = TRIP_UPDATES_TIMEOUT_MS)
{
    const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
    if (!response.ok)
    {
        throw new Error('Feed request failed with status ' + response.status);
    }
    return Buffer.from(await response.arrayBuffer());
}

async function UpdateArrays()
{
    const data = await ReadFeed('https://drive.google.com/uc?export=download&id=1SsCgQ0agO_EONavJoOuBPMlbcu2VcUs4', 30000);
    const archive = await unzipper.Open.buffer(data);
    const files = ['routes', 'trips', 'shapes', 'stops', 'stop_times', 'calendar', 'calendar_dates'];
    const tables = await Promise.all(files.map(async function (name)
    {
        const file = archive.files.find(file => file.path === name + '.txt');
        if (!file && name.startsWith('calendar'))
        {
            return [];
        }
        return parse(await file.buffer(), { columns: true, bom: true });
    }));
    InstallSchedule(...tables);
}

function InstallSchedule(routeRows, tripRows, shapeRows, stopRows, timeRows, calendar, exceptions)
{
    const indexedShapes = new Map();
    for (const row of shapeRows)
    {
        if (!indexedShapes.has(row.shape_id)) indexedShapes.set(row.shape_id, []);
        indexedShapes.get(row.shape_id).push(row);
    }
    for (const [id, rows] of indexedShapes)
    {
        rows.sort((a, b) => Number(a.shape_pt_sequence) - Number(b.shape_pt_sequence));
        indexedShapes.set(id, rows.map(row => [Number(row.shape_pt_lat), Number(row.shape_pt_lon)]));
    }
    const indexedTrips = new Map(tripRows.map(trip => [trip.trip_id, trip]));
    serviceSchedule = BuildSchedule(tripRows, timeRows, calendar, exceptions);
    tripsById = indexedTrips;
    shapesById = indexedShapes;
    [routes, trips, stops, stopTimes] = [routeRows, tripRows, stopRows, timeRows];
}

function BuildSchedule(tripRows, timeRows, calendar, exceptions)
{
    const windows = new Map();
    for (const row of timeRows)
    {
        for (const time of [row.arrival_time, row.departure_time])
        {
            if (!/^\d{1,2}:[0-5]\d:[0-5]\d$/.test(time?.trim())) continue;
            const [hours, minutes, seconds] = time.split(':').map(Number);
            const value = hours * 3600 + minutes * 60 + seconds;
            const window = windows.get(row.trip_id) ?? { start: value, end: value };
            window.start = Math.min(value, window.start);
            window.end = Math.max(value, window.end);
            windows.set(row.trip_id, window);
        }
    }
    const services = new Map();
    for (const trip of tripRows)
    {
        const window = windows.get(trip.trip_id);
        if (!window) continue;
        if (!services.has(trip.service_id)) services.set(trip.service_id, []);
        services.get(trip.service_id).push(window);
    }
    return { services, calendar, exceptions };
}

function ServiceExpected(schedule, now)
{
    if (!schedule?.services.size) return null;
    const { services, calendar, exceptions } = schedule;
    const local = {};
    TorontoTimeFormatter.formatToParts(new Date(now * 1000)).forEach(part => local[part.type] = Number(part.value));
    const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    let covered = false;
    let incomplete = false;
    // Evaluate the previous service day separately: GTFS hours can exceed 24.
    for (const offset of [0, -1])
    {
        const date = new Date(Date.UTC(local.year, local.month - 1, local.day + offset));
        const key = date.toISOString().slice(0, 10).replaceAll('-', '');
        const weekday = days[date.getUTCDay()];
        const active = new Set();
        for (const row of calendar)
        {
            if (key < row.start_date || key > row.end_date) continue;
            if (offset === 0) covered = true;
            if (row[weekday] === '1') active.add(row.service_id);
        }
        for (const row of exceptions)
        {
            if (row.date !== key) continue;
            if (offset === 0) covered = true;
            if (row.exception_type === '1') active.add(row.service_id);
            if (row.exception_type === '2') active.delete(row.service_id);
        }
        const elapsed = now - GetServiceDayStart(key);
        for (const service of active)
        {
            const windows = services.get(service);
            if (!windows && offset === 0) incomplete = true;
            if (windows?.some(window => window.start <= elapsed && elapsed <= window.end)) return true;
        }
    }
    return covered && !incomplete ? false : null;
}

function ConvertUnixTimestampToString(timestampSeconds)
{
    let dateObj = new Date(timestampSeconds * 1000); // Dates use milliseconds in constructor

    return Number.isFinite(dateObj.getTime()) ? DateFormatter.format(dateObj) : null;
}

// The predictions feed is large, so it is fetched at most once per TRIP_UPDATES_MAX_AGE_MS and shared between requests
async function GetTripUpdates()
{
    if (Date.now() - tripUpdatesFetchedAt > TRIP_UPDATES_MAX_AGE_MS)
    {
        tripUpdatesRequest ??= FetchTripUpdates().finally(() => tripUpdatesRequest = null);
        await tripUpdatesRequest;
    }

    return CurrentPredictions(tripUpdates, tripFeedTime, Date.now() / 1000);
}

function CurrentPredictions(updates, feedTime, now)
{
    const fresh = time => Number.isSafeInteger(time) && time >= Math.floor(now) - 90 && time <= now + 5;
    if (!fresh(feedTime)) throw new Error('Prediction feed timestamp unavailable or out of date');
    const current = updates.filter(update => fresh(update.timestamp ?? feedTime));
    if (updates.length && !current.length) throw new Error('All trip predictions are out of date');
    return current;
}

async function FetchTripUpdates()
{
    const data = await ReadFeed('https://glphprdtmgtfs.glphtrpcloud.com/tmgtfsrealtimewebservice/tripupdate/tripupdates.pb');
    let object = FeedMessage.toObject(FeedMessage.decode(data),
    {
        enums: String,
        longs: Number
    });

    tripFeedTime = object.header.timestamp;
    tripUpdates = (object.entity ?? [])
        .filter(entity => !entity.isDeleted)
        .map(entity => entity.tripUpdate)
        .filter(tripUpdate => tripUpdate?.trip?.tripId && tripUpdate.trip.scheduleRelationship !== 'CANCELED');
    tripUpdatesFetchedAt = Date.now();
}

function GetUpcomingStops(tripUpdate)
{
    let earliestTime = Date.now() / 1000 - 60;

    return (tripUpdate.stopTimeUpdate ?? [])
        .filter(stopTimeUpdate => stopTimeUpdate.scheduleRelationship !== 'SKIPPED')
        .map(stopTimeUpdate => (
        {
            stopId: stopTimeUpdate.stopId,
            stopSequence: stopTimeUpdate.stopSequence,
            arrivalTime: stopTimeUpdate.arrival?.time ?? stopTimeUpdate.departure?.time
        }))
        .filter(upcomingStop => upcomingStop.arrivalTime >= earliestTime);
}

// GTFS schedule times are counted from noon minus 12 hours, local time, on the trip's service date
function GetServiceDayStart(startDate)
{
    let noonUtcMs = Date.UTC(Number(startDate.slice(0, 4)), Number(startDate.slice(4, 6)) - 1, Number(startDate.slice(6, 8)), 12);
    let parts = {};
    TorontoTimeFormatter.formatToParts(new Date(noonUtcMs)).forEach(part => parts[part.type] = Number(part.value));
    let torontoOffsetMs = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - noonUtcMs;

    return (noonUtcMs - torontoOffsetMs) / 1000 - 12 * 60 * 60;
}

function GetDelaySeconds(tripUpdate, upcomingStop)
{
    let scheduledStop = stopTimes.find(stopTime => stopTime.trip_id === tripUpdate.trip.tripId && Number(stopTime.stop_sequence) === upcomingStop.stopSequence);

    if (!scheduledStop?.arrival_time || !tripUpdate.trip.startDate)
    {
        return null;
    }

    let [hours, minutes, seconds] = scheduledStop.arrival_time.split(':').map(Number);

    return upcomingStop.arrivalTime - (GetServiceDayStart(tripUpdate.trip.startDate) + hours * 3600 + minutes * 60 + seconds);
}

function GetVehiclePosition(vehicle)
{
    const route = routes.find(route => route.route_id === vehicle.trip?.routeId);
    const tripId = vehicle.trip?.tripId ?? null;
    const trip = tripsById.get(tripId);
    const seconds = Number(vehicle.timestamp);
    return {
        routeShortName: route?.route_short_name ?? '?',
        routeColour: route?.route_color ?? '000000',
        position: vehicle.position,
        tripHeadsign: trip?.trip_headsign ?? '',
        tripId,
        shapeId: trip?.shape_id || null,
        observedAt: Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null,
        vehicleId: vehicle.vehicle?.id?.trim() || null,
        vehicleLabel: vehicle.vehicle?.label?.trim() || null
    };
}

async function FetchVehiclePositions()
{
    const data = await ReadFeed('https://glphprdtmgtfs.glphtrpcloud.com/tmgtfsrealtimewebservice/vehicle/vehiclepositions.pb');
    const feed = FeedMessage.toObject(FeedMessage.decode(data), { longs: String });
    return ParseVehicleFeed(feed);
}

function ParseVehicleFeed(feed)
{
    if (!feed.header?.gtfsRealtimeVersion?.trim() || feed.header.incrementality === 1)
    {
        throw new Error('Expected a complete GTFS vehicle feed');
    }
    const timestamp = Number(feed.header.timestamp);
    const feedTime = Number.isSafeInteger(timestamp) && timestamp > 0 ? timestamp : null;
    const unique = new Map();
    let invalidCount = 0;
    for (const entity of feed.entity ?? [])
    {
        if (entity.isDeleted) continue;
        const { latitude, longitude } = entity.vehicle?.position ?? {};
        // Allow detours well beyond Guelph while rejecting zeroes and transposed coordinates.
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
            latitude < 43 || latitude > 44 || longitude < -81 || longitude > -79.5)
        {
            invalidCount++;
            continue;
        }
        const bus = GetVehiclePosition(entity.vehicle);
        const key = bus.vehicleId ? 'vehicle:' + bus.vehicleId : 'entity:' + entity.id;
        const previous = unique.get(key);
        if (!previous || (bus.observedAt ?? 0) > (previous.observedAt ?? 0)) unique.set(key, bus);
    }
    if (invalidCount && !unique.size) throw new Error('No valid vehicle positions in nonempty feed');
    return { positions: [...unique.values()], feedTime, invalidCount };
}

function CreateVehicleCache(load, now = () => performance.now())
{
    let request;
    let pending = false;
    let expiresAt = 0;
    return function GetVehiclePositions()
    {
        const startedAt = now();
        // Share even a rejected promise until expiry, and never overlap slow polls.
        if (!pending && (!request || startedAt >= expiresAt))
        {
            expiresAt = startedAt + VEHICLE_POSITIONS_MAX_AGE_MS;
            pending = true;
            request = load().finally(() => pending = false);
        }
        return request;
    };
}

const GetVehiclePositions = CreateVehicleCache(FetchVehiclePositions);

app.get('/bus-positions', async function (req, res)
{
    res.set('Cache-Control', 'no-store');
    try
    {
        const result = await GetVehiclePositions();
        if (req.query.health !== '1') return res.json(result.positions);
        const serverTime = Math.floor(Date.now() / 1000);
        res.json({ ...result, serverTime, serviceExpected: ServiceExpected(serviceSchedule, serverTime) });
    }
    catch (error)
    {
        res.status(FeedErrorStatus(error)).json([]);
    }
});

function ParseAlerts(entities)
{
    const alerts = [];
    for (const { isDeleted, alert } of entities)
    {
        if (isDeleted || !alert) continue;
        const description = [alert.ttsDescriptionText, alert.descriptionText, alert.headerText]
            .flatMap(value => value?.translation ?? [])
            .map(entry => entry.text?.trim())
            .find(text => text && text !== '.');
        if (!description) continue;
        const period = alert.activePeriod?.[0];
        alerts.push({
            activePeriod: {
                start: ConvertUnixTimestampToString(period?.start),
                end: ConvertUnixTimestampToString(period?.end)
            },
            routeAndStopInfo: (alert.informedEntity ?? []).map(pair => ({
                routeShortName: routes.find(route => route.route_id === pair.routeId)?.route_short_name ?? 'Unknown',
                stopName: stops.find(stop => stop.stop_id === pair.stopId)?.stop_name ?? 'Unknown'
            })),
            alertType: String(alert.effect || 'SERVICE ALERT').replaceAll('_', ' '),
            descriptionText: description.replace(/[\n\r]+/g, ' ')
        });
    }
    return alerts;
}

app.get('/alerts', async function (req, res)
{
    try
    {
        const data = await ReadFeed('https://glphprdtmgtfs.glphtrpcloud.com/tmgtfsrealtimewebservice/alert/alerts.pb');
        let object = FeedMessage.toObject(FeedMessage.decode(data),
        {
            enums: String,
            longs: Number
        });

        res.json(ParseAlerts(object.entity ?? []));
    }
    catch (error)
    {
        res.status(FeedErrorStatus(error)).json([]);
    }
});

app.get('/stop-arrivals', async function (req, res)
{
    try
    {
        let arrivals = [];

        for (let tripUpdate of await GetTripUpdates())
        {
            let upcomingStop = GetUpcomingStops(tripUpdate).find(upcomingStop => upcomingStop.stopId === req.query.stopId);

            if (!upcomingStop)
            {
                continue;
            }

            let route = routes.find(route => route.route_id === tripUpdate.trip.routeId);

            arrivals.push(
            {
                routeShortName: route?.route_short_name ?? '?',
                routeColour: route?.route_color ?? '000000',
                tripHeadsign: trips.find(trip => trip.trip_id === tripUpdate.trip.tripId)?.trip_headsign ?? '',
                arrivalTime: upcomingStop.arrivalTime
            });
        }

        arrivals.sort((arrivalA, arrivalB) => arrivalA.arrivalTime - arrivalB.arrivalTime);
        res.json(arrivals.slice(0, MAX_STOP_ARRIVALS));
    }
    catch (error)
    {
        console.error('An error occurred when getting stop arrivals:\n', error.stack);
        res.status(FeedErrorStatus(error)).json([]);
    }
});

app.get('/bus-trip', async function (req, res)
{
    try
    {
        let tripUpdate = (await GetTripUpdates()).find(tripUpdate => tripUpdate.trip.tripId === req.query.tripId);
        let upcomingStops = tripUpdate ? GetUpcomingStops(tripUpdate) : [];

        res.json(
        {
            delaySeconds: upcomingStops.length > 0 ? GetDelaySeconds(tripUpdate, upcomingStops[0]) : null,
            nextStops: upcomingStops.slice(0, MAX_NEXT_STOPS).map(upcomingStop => (
            {
                stopName: stops.find(stop => stop.stop_id === upcomingStop.stopId)?.stop_name ?? 'Unknown',
                arrivalTime: upcomingStop.arrivalTime
            }))
        });
    }
    catch (error)
    {
        console.error('An error occurred when getting the bus trip:\n', error.stack);
        res.status(FeedErrorStatus(error)).json({ delaySeconds: null, nextStops: [] });
    }
});

app.get('/trip-shapes', function (req, res)
{
    const ids = typeof req.query.ids === 'string' ? req.query.ids.split(',') : [];
    if (!ids.length || ids.length > 100 || ids.some(id => !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(id)))
    {
        return res.status(400).json({ error: 'Provide 1 to 100 comma-separated shape IDs.' });
    }
    if (!serviceSchedule) return res.status(503).json({});
    const result = Object.create(null);
    for (const id of ids)
    {
        if (shapesById.has(id)) result[id] = shapesById.get(id);
    }
    res.json(result);
});

app.get('/shape-coords-for-route-id', function (req, res)
{
    let result = [];
    let shapeIds = new Set();

    if (req.query.routeButtonText === "99 - North")
    {
        trips.filter(trip => trip.route_id === req.query.routeId && trip.trip_headsign === "99 Mainline Northbound").forEach(trip => shapeIds.add(trip.shape_id));
    }
    else if (req.query.routeButtonText === "99 - South")
    {
        trips.filter(trip => trip.route_id === req.query.routeId && trip.trip_headsign === "99 Mainline Southbound").forEach(trip => shapeIds.add(trip.shape_id));
    }
    else
    {
        trips.filter(trip => trip.route_id === req.query.routeId).forEach(trip => shapeIds.add(trip.shape_id));
    }

    shapeIds.forEach(shapeId =>
    {
        result.push((shapesById.get(shapeId) ?? []).map(([lat, lng]) => ({ lat, lng })));
    });

    res.json(result);
});

app.get('/route-data', function (req, res)
{
    if (!routes.length) return res.set('Cache-Control', 'no-store').status(503).json([]);
    let result = [];
    let tripIdStopIds = {};

    stopTimes.forEach(stopTime =>
    {
        let key = stopTime.trip_id;
        if (!tripIdStopIds[key])
        {
            tripIdStopIds[key] = { stopIds: new Set([stopTime.stop_id]) };
        }
        else
        {
            tripIdStopIds[key].stopIds.add(stopTime.stop_id);
        }
    });

    routes.forEach(route =>
    {
        let routeStopIds = new Set();

        trips
            .filter(trip => trip.route_id === route.route_id)
            .filter(trip => tripIdStopIds[trip.trip_id]?.stopIds)
            .forEach(trip =>
                tripIdStopIds[trip.trip_id].stopIds.forEach(stopId => routeStopIds.add(stopId))
            );

        let routeStops = [];
        routeStopIds.forEach(stopId =>
        {
            let stop = stops.find(stop => stop.stop_id == stopId);
            routeStops.push({ stopName: stop.stop_name, stopLat: Number(stop.stop_lat), stopLon: Number(stop.stop_lon), stopId: stop.stop_id });
        });

        result.push({ routeId: route.route_id, routeShortName: route.route_short_name, routeLongName: route.route_long_name, routeColor: route.route_color, routeStops: routeStops });
    });

    res.json(result);
});

app.get('/stop-ids-for-trip-headsign', function (req, res)
{
    let result = [];
    let tripHeadsign = req.query.tripHeadsign;

    let tripIdStopIds = {};

    stopTimes.forEach(stopTime =>
    {
        let key = stopTime.trip_id;
        if (!tripIdStopIds[key])
        {
            tripIdStopIds[key] = { stopIds: new Set([stopTime.stop_id]) };
        }
        else
        {
            tripIdStopIds[key].stopIds.add(stopTime.stop_id);
        }
    });

    trips
        .filter(trip => trip.trip_headsign === tripHeadsign)
        .filter(trip => tripIdStopIds[trip.trip_id]?.stopIds)
        .forEach(trip =>
            tripIdStopIds[trip.trip_id].stopIds.forEach(stopId => result.push(stopId))
        );

    res.json(result);
});

async function RefreshSchedule()
{
    try
    {
        await UpdateArrays();
        setTimeout(RefreshSchedule, 1000 * 60 * 60 * 24);
    }
    catch (error)
    {
        console.error('Schedule unavailable, retrying in one minute:', error.message);
        setTimeout(RefreshSchedule, 60000);
    }
}

if (require.main === module)
{
    RefreshSchedule().then(() => app.listen(8081));
}

module.exports = { app, GetVehiclePosition, CreateVehicleCache, BuildSchedule, ServiceExpected, ParseVehicleFeed, CurrentPredictions, ParseAlerts, InstallSchedule };
