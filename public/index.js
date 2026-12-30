'use strict';

const $ = id => document.getElementById(id);
const wide = matchMedia('(min-width:760px), (orientation:landscape) and (min-width:540px)');
const initial = () => wide.matches ? [43.5454, -80.2497] : [43.5451, -80.2466];
const map = L.map('map', {zoomControl: false, doubleClickZoom: true, minZoom: 10, maxZoom: 19})
    .setView(initial(), 15);
map.attributionControl.setPrefix(false);
const SHOWN_POI_CLASSES = ['park', 'school', 'college', 'hospital'];
const SHOWN_TRANSIT_CLASSES = ['airport', 'rail'];
const topo = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 19, attribution: 'Tiles © <a href="https://www.arcgis.com/home/item.html?id=30e5fe3149c34df1ba922e6f5bbf808f">Esri</a>, HERE, Garmin, NRCan, OpenStreetMap contributors'
});
let streets = topo;
if (window.maplibregl && L.maplibreGL && document.createElement('canvas').getContext('webgl2')) {
    const bright = L.maplibreGL({
        style: 'https://tiles.openfreemap.org/styles/bright',
        attribution: '<a href="https://openfreemap.org">OpenFreeMap</a> &copy; <a href="https://www.openmaptiles.org/">OpenMapTiles</a> Data from <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    });
    bright.on('add', () => {
        const gl = bright.getMaplibreMap();
        const fallback = () => {
            if (map.hasLayer(bright) && bright.getMaplibreMap() === gl) {
                map.removeLayer(bright);
                streets = topo.addTo(map);
            }
        };
        const timeout = setTimeout(fallback, 12000);
        bright.once('remove', () => clearTimeout(timeout));
        gl.once('load', () => clearTimeout(timeout));
        gl.on('error', event => {
            if (!gl.isStyleLoaded() && !event.tile && !event.sourceId) fallback();
        });
        gl.on('webglcontextlost', () => setTimeout(fallback, 0));
        AdjustMapLabels(gl);
    });
    streets = bright;
}
streets.addTo(map);

function AdjustMapLabels(maplibreMap)
{
    maplibreMap.once('style.load', () =>
    {
        ['poi_r1', 'poi_r7', 'poi_r20'].forEach(layerId =>
        {
            maplibreMap.setFilter(layerId, ['all', maplibreMap.getFilter(layerId), ['in', ['get', 'class'], ['literal', SHOWN_POI_CLASSES]]]);
        });

        maplibreMap.setFilter('poi_transit', ['in', ['get', 'class'], ['literal', SHOWN_TRANSIT_CLASSES]]);

        // Show main street names at the default zoom. MapLibre zoom is one less than Leaflet zoom
        maplibreMap.setLayerZoomRange('highway-name-major', 11, 24);

        ['highway-name-major', 'highway-name-minor', 'highway-name-path'].forEach(layerId =>
        {
            maplibreMap.setLayoutProperty(layerId, 'text-size', ['interpolate', ['linear'], ['zoom'], 12, 13, 16, 16]);
            maplibreMap.setPaintProperty(layerId, 'text-color', '#222');
            maplibreMap.setPaintProperty(layerId, 'text-halo-color', '#fff');
            maplibreMap.setPaintProperty(layerId, 'text-halo-width', 2);
        });
    });
}
const satellite = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 19, attribution: 'Tiles © Esri, Maxar, Earthstar Geographics'
});
const busLayer = L.layerGroup().addTo(map);
const lineLayer = L.layerGroup().addTo(map);
const stopLayer = L.layerGroup().addTo(map);
const selected = new Set();
const routes = new Map();
const stops = new Map();
const artwork = {}, orientations = new Map();
let buses = [], alerts = [], active, highlight, locationMarker;
let routeSize = wide.matches ? 'half' : 'peek';
let showStops = false, feed = null, failed = false;
let toastTimer, timer, current, detailVersion = 0, iconId = 0;
let nextPoll = 0, countdownTimer;

function node(tag, text, className) {
    const item = document.createElement(tag);
    if (text != null) item.textContent = text;
    if (className) item.className = className;
    return item;
}

function notify(text) {
    clearTimeout(toastTimer);
    $('toast').textContent = text;
    $('toast').hidden = false;
    toastTimer = setTimeout(() => $('toast').hidden = true, 3800);
}

async function request(path, params, signal) {
    const url = path + (params ? '?' + new URLSearchParams(params) : '');
    const timeout = new AbortController();
    const cancel = () => timeout.abort();
    signal?.addEventListener('abort', cancel);
    const id = setTimeout(cancel, 9000);
    try {
        const response = await fetch(url, {signal: timeout.signal, cache: 'no-store'});
        if (!response.ok) throw new Error(path);
        return await response.json();
    } finally {
        clearTimeout(id);
        signal?.removeEventListener('abort', cancel);
    }
}

function routeKey(bus) {
    const number = String(bus.routeShortName);
    if (number !== '99') return number;
    const direction = /\b(North|South)bound/i.exec(bus.tripHeadsign) ||
        /^99 Direct (North|South)\b/i.exec(bus.tripHeadsign);
    return number + (direction ? direction[1][0].toUpperCase() : '');
}

function busKey(bus) {
    return JSON.stringify([bus.vehicleId, bus.tripId]);
}

function electric(bus) {
    const label = bus.vehicleLabel?.trim() || '';
    return /^\d+E$/i.test(label) || (/^\d+$/.test(label) && Number(label) >= 285 && Number(label) <= 303);
}

function busIcon(bus, size) {
    const label = String(bus.routeShortName) === '99' && /^99 Direct\b/i.test(bus.tripHeadsign) ? '99D' : routeKey(bus);
    const angle = bus.position.bearing;
    const known = Number.isFinite(angle) && angle >= 0 && angle <= 360;
    const key = busKey(bus);
    const previous = orientations.get(key);
    const radians = angle * Math.PI / 180;
    const north = label === '99N' || (label !== '99S' &&
        (known && Math.abs(Math.cos(radians)) > 0.01 ? Math.cos(radians) > 0 : previous?.north ?? false));
    const east = known && Math.abs(Math.sin(radians)) > 0.15 ? Math.sin(radians) > 0 : previous?.east ?? !north;
    orientations.set(key, {north, east});
    const svg = artwork[(electric(bus) ? '' : 'Standard') + (north ? 'Rear' : 'Front')].cloneNode(true);
    if (north === east) svg.querySelector('#bus-body').setAttribute('transform', 'translate(120 0) scale(-1 1)');
    const arrow = svg.querySelector('#heading');
    if (known) arrow.setAttribute('transform', 'rotate(' + angle + ' 60 60)');
    else arrow.remove();
    const text = svg.querySelector('#route text');
    text.textContent = label;
    text.setAttribute('font-family', 'Nunito, sans-serif');
    text.setAttribute('font-weight', '900');
    const fontSize = label.length <= 3 ? 28.8 : 1.2 * Math.min(19, 57 / label.length);
    text.setAttribute('font-size', fontSize);
    text.setAttribute('y', 47 + fontSize * 0.355);
    if (label.length >= 3) {
        const badge = svg.querySelector('#route rect');
        const width = label.length === 3 ? 68 : 58;
        badge.setAttribute('x', 60 - width / 2);
        badge.setAttribute('width', width);
    }
    const prefix = 'bus-' + (++iconId) + '-';
    svg.querySelectorAll('[id]').forEach(el => el.id = prefix + el.id);
    svg.querySelectorAll('[fill="url(#blue)"]').forEach(el => el.setAttribute('fill', 'url(#' + prefix + 'blue)'));
    return L.divIcon({
        html: svg, className: 'bus' + (active?.bus === key ? ' selected' : ''),
        iconSize: [size, size], iconAnchor: [size / 2, size / 2]
    });
}

function renderBuses() {
    if (Object.keys(artwork).length !== 4) return;
    busLayer.clearLayers();
    const size = map.getZoom() >= 16 ? 76 : map.getZoom() >= 14 ? 66 : 54;
    for (const bus of buses) {
        if (selected.size && !selected.has(routeKey(bus))) continue;
        const position = L.latLng(bus.position.latitude, bus.position.longitude);
        const title = bus.tripHeadsign + (bus.vehicleLabel ? ' · Bus ' + bus.vehicleLabel : '');
        const marker = L.marker(position, {title, icon: busIcon(bus, size), autoPanOnFocus: false})
            .on('click', () => openDetail({bus: busKey(bus)})).addTo(busLayer);
        marker.getElement().setAttribute('aria-label', title);
    }
    updateCount();
}

function updateCount() {
    $('count').textContent = selected.size ? [...selected].join(', ') :
        'Guelph Transit' + (buses.length ? ' · ' + buses.length + ' buses' : '');
    $('clear').hidden = !selected.size;
}

function elapsed(seconds) {
    if (seconds < 60) return seconds + 's ago';
    if (seconds < 3600) return Math.floor(seconds / 60) + ' min ago';
    if (seconds < 86400) return Math.floor(seconds / 3600) + ' hr ago';
    return Math.floor(seconds / 86400) + ' days ago';
}

function clock(unix) {
    return new Date(unix * 1000).toLocaleTimeString('en-CA', {
        hour: 'numeric', minute: '2-digit', timeZone: 'America/Toronto'
    });
}

function displayAge() {
    const now = performance.now();
    const status = FeedHealth.status(feed, failed, now);
    if (status === 'No scheduled service' && buses.length) {
        buses = [];
        renderBuses();
        if (active?.bus) loadDetail();
    }
    const error = status === 'Possible data error';
    $('freshness').classList.toggle('live', status === 'Live');
    $('freshness').classList.toggle('error', error);
    $('freshness').title = error ? 'Bus positions may be delayed or wrong. Tap to retry.' : 'Refresh bus positions';
    const remaining = nextPoll - now;
    const secondsLeft = Math.max(1, Math.ceil(remaining / 1000));
    const countdown = 'Next update in ' + secondsLeft + (secondsLeft === 1 ? ' second' : ' seconds');
    $('freshness').textContent = status + ' · ' + countdown;
    if (active?.bus) {
        const bus = buses.find(b => busKey(b) === active.bus);
        if (!bus) return;
        const seconds = FeedHealth.age(bus.observedAt, FeedHealth.now(feed, now));
        $('age').textContent = (error ? 'Possible data error · ' : '') +
            (seconds == null ? 'Position age unknown' : 'Position reported ' + elapsed(seconds) +
            (seconds > 90 ? ' · Stale' : seconds > 60 ? ' · Delayed' : ''));
    }
}

function tickCountdown() {
    clearTimeout(countdownTimer);
    if (document.hidden) return;
    displayAge();
    const remaining = nextPoll - performance.now();
    const untilBoundary = remaining > 0 ? remaining - (Math.ceil(remaining / 1000) - 1) * 1000 : 1000;
    countdownTimer = setTimeout(tickCountdown, Math.ceil(untilBoundary));
}

async function refresh() {
    if (document.hidden || current) return;
    clearTimeout(timer);
    nextPoll = performance.now() + 5000;
    const controller = current = new AbortController();
    tickCountdown();
    try {
        const data = await request('bus-positions', {health: 1}, controller.signal);
        if (current !== controller) return;
        feed = FeedHealth.read(data, performance.now(), feed);
        buses = FeedHealth.status(feed, false, performance.now()) === 'No scheduled service' ? [] : feed.positions;
        failed = false;
    } catch {
        if (current !== controller) return;
        failed = true;
    } finally {
        if (current === controller) {
            current = null;
            timer = setTimeout(refresh, Math.max(0, nextPoll - performance.now()));
            renderBuses();
            tickCountdown();
            if (active?.bus || active?.stop) loadDetail();
        }
    }
}

function suspend() {
    clearTimeout(timer);
    clearTimeout(countdownTimer);
    current?.abort();
    current = null;
    detailVersion++;
}

document.addEventListener('visibilitychange', () => document.hidden ? suspend() : refresh());
window.addEventListener('pagehide', suspend);
window.addEventListener('pageshow', event => { if (event.persisted) refresh(); });
window.addEventListener('online', refresh);
$('freshness').onclick = () => {
    closeSearch();
    refresh();
};

function renderLines() {
    lineLayer.clearLayers();
    stopLayer.clearLayers();
    const visible = new Set();
    for (const key of selected) {
        const route = routes.get(key);
        if (route.shapes?.length) {
            L.polyline(route.shapes, {color: route.color, weight: 5, opacity: .87, interactive: false}).addTo(lineLayer);
        }
        if (showStops) {
            for (const stop of route.routeStops) {
                if (!route.direction || route.stopIds?.includes(stop.stopId)) visible.add(stop.stopId);
            }
        }
    }
    if (showStops) {
        for (const stop of stops.values()) {
            if (selected.size && !visible.has(stop.stopId)) continue;
            L.circleMarker([stop.stopLat, stop.stopLon], {
                radius: 6, weight: 2, color: '#194068', fillColor: 'white', fillOpacity: 1
            }).on('click', () => openDetail({stop})).addTo(stopLayer);
        }
    }
}

async function loadRoute(route) {
    const {routeId, routeButtonText, direction} = route;
    const tripHeadsign = '99 Mainline ' + direction + 'bound';
    try {
        const [shapes, ids] = await Promise.all([
            request('shape-coords-for-route-id', {routeId, routeButtonText}),
            direction ? request('stop-ids-for-trip-headsign', {tripHeadsign}) : null
        ]);
        route.shapes = shapes;
        route.stopIds = ids;
        renderLines();
    } catch {
        notify('Route line unavailable. Bus filters are still active.');
    }
}

function applyFilters() {
    for (const [key, route] of routes) route.button.setAttribute('aria-pressed', selected.has(key));
    updateCount();
    renderBuses();
    renderLines();
}

function toggleRoute(route) {
    if (selected.has(route.key)) selected.delete(route.key);
    else {
        selected.add(route.key);
        if (!route.shapes) loadRoute(route);
    }
    applyFilters();
}

function makeButton(route) {
    const button = node('button');
    const badge = node('span', route.key, 'badge');
    badge.style.setProperty('--color', route.color);
    const rgb = route.color.match(/[a-f\d]{2}/gi).map(value => parseInt(value, 16) / 255);
    const luminance = rgb.reduce((sum, n, i) => sum + [0.2126, 0.7152, 0.0722][i] * Math.pow((n + .055) / 1.055, 2.4), 0);
    badge.style.setProperty('--text', luminance > .18 ? '#050b12' : 'white');
    button.append(badge, node('span', route.name, 'name'));
    button.setAttribute('aria-label', route.key + ' ' + route.name);
    button.setAttribute('aria-pressed', selected.has(route.key));
    button.onclick = () => toggleRoute(route);
    return button;
}

async function loadRoutes() {
    const catalogue = await request('route-data');
    const rank = route => route.routeShortName === '99' ? 0 : parseInt(route.routeShortName) || 100;
    $('routes').replaceChildren();
    for (const data of catalogue.sort((a, b) => rank(a) - rank(b))) {
        for (const stop of data.routeStops) stops.set(stop.stopId, stop);
        for (const direction of data.routeShortName === '99' ? ['North', 'South'] : ['']) {
            const key = data.routeShortName + direction.slice(0, 1);
            const name = data.routeLongName + (direction ? ' ' + direction + 'bound' : '');
            const color = /^[\da-f]{6}$/i.test(data.routeColor) ? '#' + data.routeColor : '#245586';
            const routeButtonText = data.routeShortName + ' - ' + (direction || name);
            const route = {...data, key, name, color, direction, routeButtonText};
            route.button = makeButton(route);
            $('routes').append(route.button);
            routes.set(key, route);
        }
    }
    renderLines();
    if ($('search').value) search();
}

function closeSearch(restoreFocus = false) {
    if ($('searchBar').hidden) return;
    $('results').hidden = true;
    $('search').value = '';
    $('search').blur();
    $('searchBar').hidden = true;
    $('openSearch').hidden = false;
    $('openSearch').setAttribute('aria-expanded', 'false');
    if (restoreFocus) $('openSearch').focus({preventScroll: true});
}

$('openSearch').onclick = () => {
    $('options').hidden = true;
    $('openSearch').hidden = true;
    $('openSearch').setAttribute('aria-expanded', 'true');
    $('searchBar').hidden = false;
    $('search').focus({preventScroll: true});
};
$('closeSearch').onclick = () => closeSearch(true);
document.addEventListener('pointerdown', event => {
    if (!event.target.closest('header')) closeSearch();
}, true);

function search() {
    const value = $('search').value.trim().toLowerCase();
    const results = $('results');
    results.replaceChildren();
    results.hidden = !value;
    if (!value) return;
    const matches = [...routes.values()].filter(r => r.key.toLowerCase().startsWith(value) || r.name.toLowerCase().includes(value));
    for (const route of matches.slice(0, 4)) {
        const item = makeButton(route);
        item.onclick = () => {
            closeSearch();
            closeDetail();
            if (!selected.has(route.key)) toggleRoute(route);
            setSize(wide.matches ? 'half' : 'peek');
            route.button.scrollIntoView({block: 'nearest', inline: 'nearest'});
        };
        results.append(item);
    }
    const stopsFound = [...stops.values()].filter(s => s.stopId.startsWith(value) || s.stopName.toLowerCase().includes(value));
    for (const stop of stopsFound.slice(0, 8)) {
        const item = node('button', stop.stopName);
        item.append(node('small', '#' + stop.stopId));
        item.onclick = () => {
            closeSearch();
            openDetail({stop});
            const zoom = 17;
            const offset = wide.matches ? [$('sheet').offsetWidth / 2, 0] : [0, -$('sheet').offsetHeight / 2 + 53];
            const center = map.project([stop.stopLat, stop.stopLon], zoom).subtract(offset);
            map.setView(map.unproject(center, zoom), zoom);
        };
        results.append(item);
    }
    if (!results.childElementCount) results.append(node('p', routes.size ? 'No stops or routes found.' : 'Loading routes…'));
}

$('search').oninput = search;
$('searchBar').onsubmit = event => {
    event.preventDefault();
    $('results').querySelector('button')?.click();
};
$('clear').onclick = () => {
    selected.clear();
    applyFilters();
};

function setSize(size) {
    if (active && size === 'peek') return closeDetail();
    if (!active) routeSize = size;
    $('sheet').dataset.size = size;
    $('toggle').setAttribute('aria-expanded', size !== 'peek');
    $('toggle').title = size === 'peek' ? 'Show route list' : 'Collapse routes';
    if (size === 'full') $('options').hidden = true;
}

$('toggle').onclick = () => setSize(routeSize === 'peek' ? 'half' : 'peek');
$('expand').onclick = () => setSize('full');
const grip = $('grip');
let drag;
grip.onpointerdown = event => {
    grip.setPointerCapture(event.pointerId);
    drag = {y: event.clientY, height: $('sheet').offsetHeight};
};
grip.onpointermove = event => {
    if (!drag) return;
    const delta = (wide.matches ? 1 : -1) * (event.clientY - drag.y);
    $('sheet').style.height = 'clamp(var(--peek), ' + (drag.height + delta) + 'px, var(--full))';
};
grip.onpointerup = () => {
    if (!drag) return;
    const sheet = $('sheet');
    const target = sheet.offsetHeight;
    const choices = ['peek', 'half', 'full'].map(size => {
        sheet.style.height = 'var(--' + size + ')';
        return {size, distance: Math.abs(sheet.offsetHeight - target)};
    });
    sheet.style.height = '';
    drag = null;
    setSize(choices.sort((a, b) => a.distance - b.distance)[0].size);
};
grip.onpointercancel = () => {
    drag = null;
    $('sheet').style.height = '';
};

function closeDetail() {
    detailVersion++;
    active = null;
    highlight?.remove();
    $('detail').hidden = true;
    $('heading').hidden = $('routes').hidden = false;
    setSize(routeSize);
    renderBuses();
}

function openDetail(selection) {
    closeSearch();
    $('options').hidden = true;
    active = selection;
    highlight?.remove();
    if (active.stop) {
        highlight = L.circleMarker([active.stop.stopLat, active.stop.stopLon], {
            color: 'white', weight: 4, radius: 10, fillColor: '#0061d5', fillOpacity: 1
        }).addTo(map);
    }
    $('detail').hidden = false;
    $('heading').hidden = $('routes').hidden = true;
    $('body').textContent = 'Loading…';
    $('body').scrollTop = 0;
    $('fleet').textContent = $('age').textContent = '';
    setSize('half');
    renderBuses();
    loadDetail();
}

async function loadDetail() {
    const version = ++detailVersion;
    const body = $('body');
    const title = $('title');
    if (active.about) {
        title.textContent = 'Guelph Transit Map';
        body.replaceChildren($('credits').content.cloneNode(true));
        return;
    }
    if (active.alerts) {
        title.textContent = 'Service alerts';
        body.replaceChildren();
        if (!alerts?.length) body.textContent = alerts ? 'No active alerts.' : 'Alerts unavailable.';
        for (const alert of alerts || []) {
            body.append(node('h2', alert.alertType), node('p', alert.descriptionText));
        }
        return;
    }
    const stop = active.stop;
    const bus = active.bus && buses.find(item => busKey(item) === active.bus);
    if (!stop && !bus) {
        $('age').textContent = '';
        body.textContent = 'This bus is no longer reporting on this trip.';
        return;
    }
    title.textContent = stop ? stop.stopName : bus.tripHeadsign || 'Route ' + bus.routeShortName;
    $('fleet').textContent = stop ? 'Stop #' + stop.stopId :
        bus.vehicleLabel ? 'Bus ' + bus.vehicleLabel + (electric(bus) ? ' · Electric' : '') : '';
    displayAge();
    const path = stop ? 'stop-arrivals' : 'bus-trip';
    const key = stop ? stop.stopId : bus.tripId;
    try {
        const result = await request(path, stop ? {stopId: key} : {tripId: key});
        if (version !== detailVersion) return;
        const rows = stop ? result : result.nextStops;
        body.replaceChildren();
        if (!stop && result.delaySeconds != null) {
            const mins = Math.round(result.delaySeconds / 60);
            body.append(node('strong', !mins ? 'On time' : Math.abs(mins) + (mins > 0 ? ' min late' : ' min early')));
        }
        body.append(node('h2', stop ? 'Upcoming arrivals' : 'Next stops'));
        if (!rows.length) body.append(node('p', 'No upcoming times available.'));
        for (const row of rows) {
            const item = node('div', null, 'row');
            const currentTime = feed ? FeedHealth.now(feed, performance.now()) : Date.now() / 1000;
            const mins = Math.round((row.arrivalTime - currentTime) / 60);
            const time = mins >= 60 ? clock(row.arrivalTime) : mins <= 0 ? 'Now' : mins + ' min';
            item.append(node('span', row.stopName || row.tripHeadsign || row.routeShortName), node('strong', time));
            body.append(item);
        }
    } catch {
        if (version === detailVersion) body.textContent = 'Upcoming times unavailable.';
    }
}

$('close').onclick = closeDetail;
$('alerts').onclick = () => openDetail({alerts: true});
$('about').onclick = () => openDetail({about: true});
$('plus').onclick = () => map.zoomIn();
$('minus').onclick = () => map.zoomOut();
$('layers').onclick = () => {
    closeSearch();
    $('options').hidden = !$('options').hidden;
};
$('satellite').onclick = () => {
    const on = map.hasLayer(streets);
    map.removeLayer(on ? streets : satellite);
    map.addLayer(on ? satellite : streets);
    $('satellite').setAttribute('aria-pressed', on);
};
$('stops').onclick = () => {
    showStops = !showStops;
    $('stops').setAttribute('aria-pressed', showStops);
    renderLines();
};
$('reset').onclick = () => {
    closeDetail();
    $('options').hidden = true;
    $('clear').click();
    if (showStops) $('stops').click();
    if (map.hasLayer(satellite)) $('satellite').click();
    locationMarker?.remove();
    map.setView(initial(), 15);
};
$('locate').onclick = () => {
    $('options').hidden = true;
    const denied = () => notify('Location unavailable. Check your browser permissions.');
    if (!navigator.geolocation) return denied();
    navigator.geolocation.getCurrentPosition(({coords}) => {
        const point = [coords.latitude, coords.longitude];
        locationMarker?.remove();
        locationMarker = L.circleMarker(point, {
            radius: 9, color: 'white', fillColor: '#0078ff', fillOpacity: 1, weight: 3
        }).addTo(map);
        map.setView(point, 16);
    }, denied, {timeout: 10000});
};
map.on('click', () => {
    closeSearch();
    $('options').hidden = true;
    if (active) closeDetail();
});
document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (!$('searchBar').hidden) {
        event.preventDefault();
        closeSearch(true);
    }
    else if (!$('options').hidden) $('options').hidden = true;
    else if (active) closeDetail();
    else setSize('peek');
});
map.on('zoomend', renderBuses);
new ResizeObserver(() => map.invalidateSize({pan: false})).observe($('map'));

async function InitializeMap() {
    setSize(routeSize);
    refresh();
    loadRoutes().catch(() => $('routes').textContent = 'Routes unavailable.');
    request('alerts').catch(() => null).then(data => {
        alerts = data;
        if (active?.alerts) loadDetail();
    });
    await Promise.all(['Front', 'Rear', 'StandardFront', 'StandardRear'].map(async name => {
        const response = await fetch(name + '.svg');
        const svg = new DOMParser().parseFromString(await response.text(), 'image/svg+xml').documentElement;
        if (svg.tagName !== 'svg') throw new Error(name);
        artwork[name] = svg;
    }));
    renderBuses();
}

InitializeMap().catch(() => notify('Could not load bus artwork. Refresh to retry.'));
