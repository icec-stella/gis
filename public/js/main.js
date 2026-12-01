// Global variables
let map;
let walmartMarkers = [];
let linacMarkers = [];
let hospitalMarkers = [];
let stateLayer;
let usBoundaryLayer;
let legendControl; // Add global reference to legend control
/** Whether per-state OSRM gap classification has been computed for the current state + drive time. */
let gapsComputed = false;
/** OSRM gap pin keys from the latest /api/metrics response (lat,lng at 7 dp). */
let osrmLinacGapPinKeys = null;
let osrmSystemicGapPinKeys = null;
/** Counts + context from the latest gap classification (drive the dynamic legend + popups). */
let gapViableCount = 0;
let gapSystemicCount = 0;
let gapContextMinutes = null;
let gapContextHospMin = null;

/**
 * Fixed hospital backstop drive-time ceiling — must match server.js HOSPITAL_BACKSTOP_MINUTES.
 * Used for table headers / CSV labels that render before any /api/metrics response arrives;
 * live responses also carry it as `metrics.hospitalBackstopMinutes` (preferred where available).
 */
const HOSPITAL_BACKSTOP_MINUTES = 30;

/**
 * Where /api/metrics gets its drive times: 'snapshot' (precomputed, returns instantly) or 'live'
 * (OSRM on every request, minutes per run). Read once at startup from /api/metrics-source.
 */
let metricsSource = { source: 'live' };

async function loadMetricsSource() {
    try {
        metricsSource = await fetchWithCacheBusting('/api/metrics-source');
    } catch (error) {
        console.warn('[Metrics] Could not read metrics source; assuming live OSRM.', error);
    }
}

/** True when the server answers metrics from the precomputed snapshot at this drive time. */
function metricsArePrecomputed(minutes) {
    return (
        metricsSource.source === 'snapshot' &&
        Number(minutes) >= Number(metricsSource.minDriveMinutes || 0)
    );
}

function getDriveTimeMinutes() {
    const el = document.getElementById('max-drive-minutes');
    if (!el) return 60;
    const v = parseFloat(el.value, 10);
    return Number.isFinite(v) ? v : 60;
}

const INFO_ICON =
    '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.75" fill="none" stroke="currentColor" stroke-width="1.5"/>' +
    '<rect x="7.25" y="7" width="1.5" height="4.5" rx=".75" fill="currentColor"/><circle cx="8" cy="4.9" r=".95" fill="currentColor"/></svg>';

/** Small (i) button; its definition shows in the shared tooltip on hover or keyboard focus. */
function infoTip(label, text) {
    return `<button type="button" class="info-tip" data-tip="${escapePopupText(text)}" aria-label="${escapePopupText(`${label}: ${text}`)}">${INFO_ICON}</button>`;
}

/** Plain-language definitions shared by the state summary cards and the Compare states table. */
function metricDefinitions(minutes, hospMin, scope) {
    return {
        gaps: `Walmarts with no LINAC (radiation therapy) center within a ${minutes}-minute drive, using OSRM road routing. LINACs in bordering states count, except for Alaska and Hawaii, which use in-state LINACs only.`,
        viable: `Walmarts with no LINAC within a ${minutes}-minute drive, but a general acute or critical access hospital within ${hospMin} minutes: a possible host site for a new LINAC.`,
        systemic: `Walmarts with no LINAC within a ${minutes}-minute drive and no general acute or critical access hospital within ${hospMin} minutes either.`,
        walmarts: `All Walmart locations ${scope}.`,
        centers: `Radiation therapy centers ${scope} that have at least one LINAC.`,
        linacs: `LINAC machines ${scope}, counted across all centers. One center can have several.`
    };
}

/** Shared dashboard modal grid (LINAC gaps + viable/systemic splits + inventory). */
function formatDashboardCardsHTML(metrics, minutes) {
    const m = metrics || {};
    const hospMin = Number.isFinite(m.hospitalBackstopMinutes) ? m.hospitalBackstopMinutes : HOSPITAL_BACKSTOP_MINUTES;
    const scope = document.getElementById('state')?.value === 'US' ? 'nationwide' : 'in state';
    const defs = metricDefinitions(minutes, hospMin, scope);
    const stat = (label, value, note, tip, kind) => `
        <div class="stat">
            <div class="stat-label">${kind ? `<span class="swatch swatch--${kind}"></span>` : ''}${label}${infoTip(label, tip)}</div>
            <div class="stat-value">${(value || 0).toLocaleString()}</div>
            <div class="stat-note">${note}</div>
        </div>`;
    return [
        stat('LINAC gaps', m.walmartsOutsideRange, `No LINAC within ${minutes} min`, defs.gaps),
        stat('Viable gaps', m.viableGapWalmarts, `Hospital within ${hospMin} min`, defs.viable, 'viable'),
        stat('Systemic gaps', m.systemicGapWalmarts, `No hospital within ${hospMin} min`, defs.systemic, 'systemic'),
        stat('Walmarts', m.totalWalmarts, `Total ${scope}`, defs.walmarts, 'walmart'),
        stat('LINAC centers', m.cityCentersWithinRange, `Total ${scope}`, defs.centers, 'linac'),
        stat('LINACs', m.linacsWithinRange, `Machines ${scope}`, defs.linacs)
    ].join('');
}

/** One floating tooltip for every [data-tip] element; positioned in the viewport so dialogs never clip it. */
function initTooltips() {
    const tip = document.createElement('div');
    tip.className = 'tooltip-bubble';
    tip.setAttribute('role', 'tooltip');
    tip.hidden = true;
    document.body.appendChild(tip);
    let current = null;

    const show = (el) => {
        current = el;
        tip.textContent = el.dataset.tip;
        tip.style.left = '0px';
        tip.style.top = '0px';
        tip.hidden = false;
        const r = el.getBoundingClientRect();
        const t = tip.getBoundingClientRect();
        const left = Math.max(8, Math.min(r.left + r.width / 2 - t.width / 2, window.innerWidth - t.width - 8));
        let top = r.bottom + 8;
        if (top + t.height > window.innerHeight - 8) top = r.top - t.height - 8;
        tip.style.left = `${left}px`;
        tip.style.top = `${top}px`;
    };
    const hide = () => {
        current = null;
        tip.hidden = true;
    };

    document.addEventListener('mouseover', (e) => {
        const el = e.target.closest('[data-tip]');
        if (el && el !== current) show(el);
        else if (!el && current && current !== document.activeElement) hide();
    });
    document.addEventListener('focusin', (e) => {
        const el = e.target.closest('[data-tip]');
        if (el) show(el);
        else hide();
    });
    document.addEventListener('focusout', hide);
    document.addEventListener('scroll', hide, true);
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') hide();
    });
}

const DIALOG_LOADING_HTML = `
    <div class="dialog-loading">
        <div class="spinner-border" role="status"><span class="visually-hidden">Loading…</span></div>
    </div>`;

function dialogErrorHTML(message) {
    return `<div class="dialog-error" role="alert">${escapePopupText(message)}</div>`;
}

/** Label for the summary button and dialog title, e.g. "Texas summary" / "U.S. summary". */
function summaryLabel(state) {
    if (state === 'US') return 'U.S. summary';
    return state && stateNames[state] ? `${stateNames[state]} summary` : 'State summary';
}

/** "About this map": opens on a viewer's first visit, and anytime from the sidebar link. */
const ABOUT_SEEN_KEY = 'linac-about-seen';
let aboutReturnFocus = null;

function openAbout() {
    aboutReturnFocus = document.activeElement;
    document.getElementById('about-overlay').classList.remove('d-none');
    document.getElementById('about-dialog').classList.remove('d-none');
    document.querySelector('#about-dialog .dialog-body').scrollTop = 0;
    document.getElementById('about-done').focus();
    try {
        localStorage.setItem(ABOUT_SEEN_KEY, '1');
    } catch (e) {
        // Storage unavailable (private mode, blocked site data): the dialog just shows again next visit.
    }
}

function closeAbout() {
    document.getElementById('about-overlay').classList.add('d-none');
    document.getElementById('about-dialog').classList.add('d-none');
    if (aboutReturnFocus && aboutReturnFocus.focus) aboutReturnFocus.focus();
    aboutReturnFocus = null;
}

function aboutIsOpen() {
    return !document.getElementById('about-dialog').classList.contains('d-none');
}

function initAbout() {
    document.getElementById('about-button').addEventListener('click', openAbout);
    document.getElementById('close-about').addEventListener('click', closeAbout);
    document.getElementById('about-done').addEventListener('click', closeAbout);
    document.getElementById('about-overlay').addEventListener('click', closeAbout);

    let seen = false;
    try {
        seen = localStorage.getItem(ABOUT_SEEN_KEY) === '1';
    } catch (e) {
        seen = false;
    }
    if (!seen) openAbout();
}

function closeDialog() {
    document.getElementById('modal-overlay').classList.add('d-none');
    document.getElementById('dashboard-modal').classList.add('d-none');
}

/** Pan/zoom to a point when a location is selected from the map or list (no drive-time circle). */
function flyMapTo(latLng, preferredZoom = 12) {
    if (!map || !latLng) return;
    const z = Math.max(preferredZoom, map.getZoom());
    map.flyTo(latLng, z, { animate: true, duration: 0.35 });
}

const blueMarkerIcon = L.icon({
    iconUrl: '/images/markers/marker-icon-blue.png',
    iconSize: [12, 20],
    iconAnchor: [6, 20],
    popupAnchor: [1, -17]
});

const redMarkerIcon = L.icon({
    iconUrl: '/images/markers/marker-icon-red.png',
    iconSize: [12, 20],
    iconAnchor: [6, 20],
    popupAnchor: [1, -17]
});

const yellowMarkerIcon = L.icon({
    iconUrl: '/images/markers/marker-icon-yellow.png',
    iconSize: [12, 20],
    iconAnchor: [6, 20],
    popupAnchor: [1, -17]
});

// Marker stacking priority (added to Leaflet's latitude-based z-index): systemic gaps on top, hospitals at bottom.
const Z_INDEX_SYSTEMIC = 4000;
const Z_INDEX_GAP = 3000;
const Z_INDEX_WALMART = 2000;
const Z_INDEX_LINAC = 1000;
const Z_INDEX_HOSPITAL = 0;

/** Read a design token from styles.css (:root), with a fallback if the stylesheet hasn't applied. */
function cssVar(name, fallback) {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return v || fallback;
}

/** SVG pin fills come from the --pin-* tokens in styles.css so the UI swatches always match. */
const PIN_LINAC_HEX = cssVar('--pin-linac', '#1A7A42');
const PIN_HOSPITAL_HEX = cssVar('--pin-hospital', '#B57EDC');
const PIN_SYSTEMIC_HEX = cssVar('--pin-systemic', '#1F1F1F');
const PIN_STROKE_HEX = cssVar('--pin-stroke', '#2B2B2B');

/** Style for the US / state outline polygons. */
function boundaryStyle(fillOpacity) {
    const color = cssVar('--map-outline', '#475569');
    return { color, weight: 2, opacity: 0.9, fillColor: color, fillOpacity };
}

const MARKER_PIN_PATH =
    'M12.5 0C5.596 0 0 5.596 0 12.5c0 1.79.464 3.472 1.276 4.926L12.5 41l11.224-23.574A12.45 12.45 0 0 0 25 12.5C25 5.596 19.404 0 12.5 0z';

function pinIconDataUrl(fillHex) {
    const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="20" viewBox="0 0 25 41">` +
        `<path fill="${fillHex}" stroke="${PIN_STROKE_HEX}" stroke-width="1" d="${MARKER_PIN_PATH}"/>` +
        `<circle cx="12.5" cy="12.5" r="4.75" fill="#FFFFFF"/></svg>`;
    return `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`;
}

function makePinIcon(fillHex) {
    return L.icon({
        iconUrl: pinIconDataUrl(fillHex),
        iconSize: [12, 20],
        iconAnchor: [6, 20],
        popupAnchor: [1, -17]
    });
}

const greenMarkerIcon = makePinIcon(PIN_LINAC_HEX);
const hospitalMarkerIcon = makePinIcon(PIN_HOSPITAL_HEX);

const systemicMarkerIcon = makePinIcon(PIN_SYSTEMIC_HEX);

function escapePopupText(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function pinCoordKey(lat, lng) {
    return `${Number(lat).toFixed(7)},${Number(lng).toFixed(7)}`;
}

function buildLinacGapPinKeySet(pins) {
    const set = new Set();
    if (!Array.isArray(pins)) {
        return set;
    }
    for (const p of pins) {
        if (Number.isFinite(p.latitude) && Number.isFinite(p.longitude)) {
            set.add(pinCoordKey(p.latitude, p.longitude));
        }
    }
    return set;
}

/** Current state of the four map-layer toggles. `gaps` is only effective once gaps are computed. */
function getLayerState() {
    const gapsToggle = document.getElementById('layer-gaps');
    return {
        walmarts: !!document.getElementById('layer-walmarts')?.checked,
        hospitals: !!document.getElementById('layer-hospitals')?.checked,
        linac: !!document.getElementById('layer-linac')?.checked,
        gaps: !!(gapsToggle && gapsToggle.checked && !gapsToggle.disabled && gapsComputed)
    };
}

/**
 * Tag every Walmart marker with its OSRM gap classification from a /api/metrics response.
 * Systemic gaps (no LINAC + no hospital backstop) are a subset of LINAC gaps. The visual
 * representation (icon/visibility) is applied separately by applyLayerVisibility().
 */
function classifyWalmartGaps(metrics) {
    const gapKeys = buildLinacGapPinKeySet(metrics && metrics.linacGapWalmartPins);
    const systemicKeys = buildLinacGapPinKeySet(metrics && metrics.systemicGapWalmartPins);
    osrmLinacGapPinKeys = gapKeys;
    osrmSystemicGapPinKeys = systemicKeys;

    let viable = 0;
    let systemic = 0;
    walmartMarkers.forEach((marker) => {
        const w = marker.walmartData;
        let isSystemic = false;
        let isGap = false;
        if (w) {
            const lat = Number(w.latitude);
            const lng = Number(w.longitude);
            if (Number.isFinite(lat) && Number.isFinite(lng)) {
                const key = pinCoordKey(lat, lng);
                isSystemic = systemicKeys.has(key);
                isGap = isSystemic || gapKeys.has(key);
            }
        }
        marker._isLinacGap = isGap;
        marker._isSystemicGap = isSystemic;
        if (isGap) {
            if (isSystemic) systemic++; else viable++;
        }
    });

    gapViableCount = viable;
    gapSystemicCount = systemic;
    gapContextMinutes = getDriveTimeMinutes();
    gapContextHospMin = metrics && Number.isFinite(metrics.hospitalBackstopMinutes)
        ? metrics.hospitalBackstopMinutes
        : HOSPITAL_BACKSTOP_MINUTES;
}

/**
 * Shared popup layout for every marker type. Text fields are escaped here; `kind` picks the
 * swatch color (walmart | viable | systemic | linac | hospital).
 */
function popupHTML({ kind, kicker, title, meta = [], note = '' }) {
    const metaLines = meta.filter(Boolean).map(escapePopupText).join('<br>');
    return `
        <div class="popup">
            <div class="popup-kicker"><span class="swatch swatch--${kind}"></span>${escapePopupText(kicker)}</div>
            <div class="popup-title">${escapePopupText(title)}</div>
            ${metaLines ? `<div class="popup-meta">${metaLines}</div>` : ''}
            ${note ? `<div class="popup-note">${escapePopupText(note)}</div>` : ''}
        </div>`;
}

function walmartAddressLines(w) {
    return [
        w.street_address ? String(w.street_address) : '',
        [w.city, w.state].filter(Boolean).join(', ')
    ];
}

/** Popup HTML for a Walmart marker depending on how it is currently being shown. */
function walmartPopupHTML(marker, mode) {
    const w = marker.walmartData || {};
    const base = { title: w.name || 'Walmart', meta: walmartAddressLines(w) };
    if (mode === 'systemic') {
        return popupHTML({
            ...base,
            kind: 'systemic',
            kicker: 'Systemic gap · Walmart',
            note: `No LINAC within ${gapContextMinutes} min and no general acute or critical access hospital within ${gapContextHospMin} min (OSRM).`
        });
    }
    if (mode === 'gap') {
        return popupHTML({
            ...base,
            kind: 'viable',
            kicker: 'Viable gap · Walmart',
            note: `No LINAC within ${gapContextMinutes} min, but a general acute or critical access hospital within ${gapContextHospMin} min (OSRM).`
        });
    }
    return popupHTML({ ...base, kind: 'walmart', kicker: 'Walmart' });
}

function linacPopupHTML(linac) {
    const units = Number(linac['Number of LINACs']);
    return popupHTML({
        kind: 'linac',
        kicker: 'LINAC center',
        title: linac['LINAC Name'] || 'LINAC center',
        meta: [Number.isFinite(units) && units > 0 ? `${units} LINAC${units === 1 ? '' : 's'}` : '']
    });
}

function hospitalPopupHTML(hospital) {
    return popupHTML({
        kind: 'hospital',
        kicker: 'Hospital',
        title: hospital.NAME || 'Hospital',
        meta: [[hospital.CITY, hospital.STATE].filter(Boolean).join(', ')],
        note: 'General acute or critical access hospital'
    });
}

/**
 * Apply the current layer-toggle state to all markers. A Walmart that is a gap renders red (viable) / yellow (systemic)
 * only while the LINAC Gaps layer is on; otherwise it renders as a plain blue Walmart (or hides).
 */
/**
 * Pins are kept ON the map only while visible (hidden layers are removed, not made transparent),
 * so pans / zooms / fly animations only move what the user can see. Removals are immediate;
 * additions go through a queue drained a few milliseconds per animation frame so adding
 * thousands of pins never freezes the page (spinners and map animations stay smooth).
 */
let markerAddQueue = [];
let markerAddScheduled = false;
const MARKER_ADD_BUDGET_MS = 8;

function drainMarkerAddQueue() {
    markerAddScheduled = false;
    const start = performance.now();
    let i = 0;
    while (i < markerAddQueue.length && performance.now() - start < MARKER_ADD_BUDGET_MS) {
        const m = markerAddQueue[i++];
        if (m._shown && !map.hasLayer(m)) m.addTo(map);
    }
    markerAddQueue = markerAddQueue.slice(i);
    if (markerAddQueue.length) {
        markerAddScheduled = true;
        requestAnimationFrame(drainMarkerAddQueue);
    }
}

function setMarkerShown(marker, shown) {
    marker._shown = shown;
    if (shown) {
        if (!map.hasLayer(marker)) markerAddQueue.push(marker);
    } else if (map.hasLayer(marker)) {
        marker.closePopup();
        map.removeLayer(marker);
    }
}

function applyLayerVisibility() {
    const ls = getLayerState();
    markerAddQueue = [];

    hospitalMarkers.forEach((m) => setMarkerShown(m, ls.hospitals));
    linacMarkers.forEach((m) => setMarkerShown(m, ls.linac));

    walmartMarkers.forEach((marker) => {
        let mode = null;
        if (ls.gaps && marker._isLinacGap) {
            mode = marker._isSystemicGap ? 'systemic' : 'gap';
        } else if (ls.walmarts) {
            mode = 'walmart';
        }
        // setIcon rebuilds the pin's DOM element, so only touch pins whose kind changed.
        if (mode && mode !== marker._iconMode) {
            marker.setIcon(
                mode === 'systemic' ? systemicMarkerIcon : mode === 'gap' ? redMarkerIcon : blueMarkerIcon
            );
            marker.setZIndexOffset(
                mode === 'systemic' ? Z_INDEX_SYSTEMIC : mode === 'gap' ? Z_INDEX_GAP : Z_INDEX_WALMART
            );
            marker._iconMode = mode;
        }
        marker._popupMode = mode;
        if (mode) {
            const popupKey = `${mode}|${gapContextMinutes}|${gapContextHospMin}`;
            if (popupKey !== marker._popupKey) {
                marker.setPopupContent(walmartPopupHTML(marker, mode));
                marker._popupKey = popupKey;
            }
        }
        setMarkerShown(marker, !!mode);
    });

    if (markerAddQueue.length && !markerAddScheduled) {
        markerAddScheduled = true;
        requestAnimationFrame(drainMarkerAddQueue);
    }
}

/** Discard any computed gap classification (e.g. when state or drive time changes). */
function invalidateGaps() {
    gapsComputed = false;
    osrmLinacGapPinKeys = null;
    osrmSystemicGapPinKeys = null;
    gapViableCount = 0;
    gapSystemicCount = 0;
    walmartMarkers.forEach((m) => {
        m._isLinacGap = false;
        m._isSystemicGap = false;
    });
    const gapsToggle = document.getElementById('layer-gaps');
    if (gapsToggle) {
        gapsToggle.checked = false;
        gapsToggle.disabled = true;
    }
    if (map) {
        applyLayerVisibility();
        updateLegend();
    }
}

// Add state code to name mapping
const stateNames = {
    'AL': 'Alabama',
    'AK': 'Alaska',
    'AZ': 'Arizona',
    'AR': 'Arkansas',
    'CA': 'California',
    'CO': 'Colorado',
    'CT': 'Connecticut',
    'DC': 'District of Columbia',
    'DE': 'Delaware',
    'FL': 'Florida',
    'GA': 'Georgia',
    'HI': 'Hawaii',
    'ID': 'Idaho',
    'IL': 'Illinois',
    'IN': 'Indiana',
    'IA': 'Iowa',
    'KS': 'Kansas',
    'KY': 'Kentucky',
    'LA': 'Louisiana',
    'ME': 'Maine',
    'MD': 'Maryland',
    'MA': 'Massachusetts',
    'MI': 'Michigan',
    'MN': 'Minnesota',
    'MS': 'Mississippi',
    'MO': 'Missouri',
    'MT': 'Montana',
    'NE': 'Nebraska',
    'NV': 'Nevada',
    'NH': 'New Hampshire',
    'NJ': 'New Jersey',
    'NM': 'New Mexico',
    'NY': 'New York',
    'NC': 'North Carolina',
    'ND': 'North Dakota',
    'OH': 'Ohio',
    'OK': 'Oklahoma',
    'OR': 'Oregon',
    'PA': 'Pennsylvania',
    'RI': 'Rhode Island',
    'SC': 'South Carolina',
    'SD': 'South Dakota',
    'TN': 'Tennessee',
    'TX': 'Texas',
    'UT': 'Utah',
    'VT': 'Vermont',
    'VA': 'Virginia',
    'WA': 'Washington',
    'WV': 'West Virginia',
    'WI': 'Wisconsin',
    'WY': 'Wyoming',
    'US': 'United States'
};

// Initialize the map
async function initializeMap() {
    // Check if the map is already initialized
    if (map) {
        // console.warn('Map is already initialized.');
        return;
    }

    try {
        map = L.map('map', {
            preferCanvas: true,
            wheelDebounceTime: 150,
            wheelPxPerZoomLevel: 120,
            zoomSnap: 0.5,
            zoomDelta: 0.5,
        }).setView([39.8283, -98.5795], 4);

        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            attribution: '© OpenStreetMap contributors'
        }).addTo(map);

        // Add legend
        legendControl = L.control({ position: 'bottomleft' });
        legendControl.onAdd = function(map) {
            const div = L.DomUtil.create('div', 'legend');
            div.innerHTML = getLegendHTML();
            return div;
        };
        legendControl.addTo(map);

        // Load US boundary and wait for it to complete
        const response = await fetch('/api/state-boundary/US');
        if (!response.ok) {
            throw new Error('Failed to load US boundary');
        }
        const data = await response.json();
        usBoundaryLayer = L.geoJSON(data[0].geojson, {
            style: boundaryStyle(0.04)
        }).addTo(map);

        // Only load markers after boundary is loaded
        await loadInitialMarkers();
    } catch (error) {
        console.error('Error initializing map:', error);
        hideLoadingOverlay();
    }
}

// Add helper function to validate coordinates
function isValidUSCoordinate(lat, lng) {
    // Rough bounding box for continental US, Alaska, and Hawaii
    const bounds = {
        continental: {
            lat: { min: 24.396308, max: 49.384358 },
            lng: { min: -125.000000, max: -66.934570 }
        },
        alaska: {
            lat: { min: 51.214183, max: 71.365162 },
            lng: { min: -179.148909, max: -130.001476 }
        },
        hawaii: {
            lat: { min: 18.910361, max: 22.236428 },
            lng: { min: -160.236328, max: -154.808349 }
        }
    };

    // Check if coordinates are within any of the US regions
    return (
        // Continental US
        (lat >= bounds.continental.lat.min && lat <= bounds.continental.lat.max &&
         lng >= bounds.continental.lng.min && lng <= bounds.continental.lng.max) ||
        // Alaska
        (lat >= bounds.alaska.lat.min && lat <= bounds.alaska.lat.max &&
         lng >= bounds.alaska.lng.min && lng <= bounds.alaska.lng.max) ||
        // Hawaii
        (lat >= bounds.hawaii.lat.min && lat <= bounds.hawaii.lat.max &&
         lng >= bounds.hawaii.lng.min && lng <= bounds.hawaii.lng.max)
    );
}

// Helper function to create a cacheBusting URL
function createCacheBustingUrl(url) {
    const cacheBuster = Date.now();
    const separator = url.includes('?') ? '&' : '?';
    return `${url}${separator}_=${cacheBuster}`;
}

async function parseJsonOrThrow(response) {
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
        const msg =
            body && typeof body === 'object' && body.message
                ? String(body.message)
                : body && typeof body === 'object' && body.error
                  ? String(body.error)
                  : `HTTP ${response.status}`;
        throw new Error(msg);
    }
    return body;
}

// Update all fetch calls to use cacheBusting
async function fetchWithCacheBusting(url, options = {}) {
    const cacheBustingUrl = createCacheBustingUrl(url);
    const response = await fetch(cacheBustingUrl, {
        ...options,
        headers: {
            ...options.headers,
            'Cache-Control': 'no-cache, no-store, must-revalidate',
            'Pragma': 'no-cache',
            'Expires': '0'
        }
    });
    return parseJsonOrThrow(response);
}

// Update loadInitialMarkers function
async function loadInitialMarkers() {
    try {
        const response = await fetchWithCacheBusting('/api/map-data?initial=true');
        const data = response;
        
        clearMap();
        
        // Pin objects are created here but not added to the map; applyLayerVisibility() adds the
        // visible ones in small per-frame batches so the page never freezes.
        const usBounds = usBoundaryLayer ? usBoundaryLayer.getBounds() : null;
        let loadedMarkers = 0;
        const hospitalsRaw = Array.isArray(data.hospital) ? data.hospital : [];
        const totalMarkers = data.walmart.length + data.linac.length + hospitalsRaw.length;

        // Add Walmart markers
        data.walmart.forEach(location => {
            if (!location.latitude || !location.longitude) {
                loadedMarkers++;
                checkLoadingComplete(loadedMarkers, totalMarkers);
                return;
            }

            const latLng = L.latLng(location.latitude, location.longitude);
            
            // Only add marker if within US bounds
            if (usBounds && usBounds.contains(latLng)) {
                const marker = L.marker(latLng, {
                    icon: blueMarkerIcon,
                    zIndexOffset: Z_INDEX_WALMART
                });
                marker._iconMode = 'walmart';

                // Attach source row so the sidebar can bucket by w.state (matches /api/metrics)
                // instead of doing client-side point-in-polygon (which disagreed on border / mislabeled rows).
                marker.walmartData = location;

                marker.bindPopup(walmartPopupHTML(marker, 'walmart'));

                walmartMarkers.push(marker);
            }
            loadedMarkers++;
            checkLoadingComplete(loadedMarkers, totalMarkers);
        });

        // Count LINAC entries with missing coordinates
        const missingCoordinates = data.linac.filter(location => 
            !location.Latitude || !location.Longitude || 
            isNaN(location.Latitude) || isNaN(location.Longitude)
        ).length;

        // Count LINAC entries outside US bounds
        const outsideUSBounds = data.linac.filter(location => {
            if (!location.Latitude || !location.Longitude || 
                isNaN(location.Latitude) || isNaN(location.Longitude)) {
                return false;
            }
            return !isValidUSCoordinate(parseFloat(location.Latitude), parseFloat(location.Longitude));
        }).length;

        // Add LINAC markers
        data.linac.forEach(location => {
            if (!location.Latitude || !location.Longitude || 
                isNaN(location.Latitude) || isNaN(location.Longitude)) {
                loadedMarkers++;
                checkLoadingComplete(loadedMarkers, totalMarkers);
                return;
            }

            const latLng = L.latLng(location.Latitude, location.Longitude);
            
            if (isValidUSCoordinate(parseFloat(location.Latitude), parseFloat(location.Longitude)) &&
                (!usBounds || usBounds.contains(latLng))) {
                const marker = L.marker(latLng, {
                    icon: greenMarkerIcon,
                    zIndexOffset: Z_INDEX_LINAC
                });
                
                // Store the original LINAC data with the marker for side nav access
                marker.linacData = location;
                
                marker.bindPopup(linacPopupHTML(location));
                
                // Add click event handler for LINAC markers
                marker.on('click', function() {
                    flyMapTo(latLng, 12);
                });

                linacMarkers.push(marker);
            }
            loadedMarkers++;
            checkLoadingComplete(loadedMarkers, totalMarkers);
        });

        hospitalsRaw.forEach((hospital) => {
            const lat = parseFloat(String(hospital.LATITUDE));
            const lon = parseFloat(String(hospital.LONGITUDE));
            if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
                loadedMarkers++;
                checkLoadingComplete(loadedMarkers, totalMarkers);
                return;
            }
            const latLng = L.latLng(lat, lon);
            if (
                isValidUSCoordinate(lat, lon) &&
                (!usBounds || usBounds.contains(latLng))
            ) {
                const marker = L.marker(latLng, {
                    icon: hospitalMarkerIcon,
                    zIndexOffset: Z_INDEX_HOSPITAL
                });
                marker.hospitalData = hospital;
                marker.bindPopup(hospitalPopupHTML(hospital));
                marker.on('click', function () {
                    flyMapTo(latLng, 12);
                });
                hospitalMarkers.push(marker);
            }
            loadedMarkers++;
            checkLoadingComplete(loadedMarkers, totalMarkers);
        });

        console.log(
            `[Map] Loaded from /api/map-data: ${data.walmart.length} Walmarts, ${data.linac.length} LINAC rows, general acute & critical access hospitals ${hospitalsRaw.length} (OPEN; markers inside US polygon + bbox)`
        );
        console.log(`Total LINAC Centers displayed on map (red markers): ${linacMarkers.length}`);
        console.log(`Total general acute & critical access hospitals displayed (purple pins): ${hospitalMarkers.length}`);
        console.log(`LINAC entries with missing/invalid coordinates: ${missingCoordinates}`);
        console.log(`LINAC entries with coordinates outside US bounds: ${outsideUSBounds}`);

        // Start streaming pins onto the map and reveal it right away — pins fill in over the
        // next second instead of the page sitting behind a frozen spinner.
        applyLayerVisibility();
        hideLoadingOverlay();
    } catch (error) {
        console.error('Error loading initial markers:', error);
        hideLoadingOverlay();
    }
}

// Update checkLoadingComplete function
function checkLoadingComplete(loaded, total) {
    // console.log(`Loading progress: ${loaded}/${total}`);
    if (loaded >= total) {
        // console.log('Loading complete, hiding overlay');
        hideLoadingOverlay();
    }
}

function hideLoadingOverlay() {
    const overlay = document.getElementById('loading-overlay');
    if (!overlay) {
        return;
    }
    overlay.classList.add('fade-out');
    // Remove the overlay from DOM after fade animation
    setTimeout(() => {
        overlay.remove();
    }, 300);
}

// Initialize event listeners
function initializeEventListeners() {
    const driveTimeSlider = document.getElementById('max-drive-minutes');
    const driveTimeValueLabel = document.getElementById('max-drive-minutes-value');
    const stateSelect = document.getElementById('state');
    const analyzeButton = document.getElementById('analyze');

    // Drive time changes invalidate any computed gaps (they are drive-time specific); the user
    // must Run Analysis again to recompute. The other layers are unaffected.
    driveTimeSlider.addEventListener('input', (e) => {
        const minutes = e.target.value;
        driveTimeValueLabel.textContent = minutes;
        console.log(`[Frontend] Max drive time changed to: ${minutes} min`);
        if (gapsComputed) {
            invalidateGaps();
        }
    });

    // Changing the state after an analysis: with precomputed results the new state's analysis is
    // instant, so run it straight away (map, gaps, list and dashboard stay in sync). In live OSRM
    // mode a run takes minutes, so just clear the old gaps until the user clicks Run Analysis.
    stateSelect.addEventListener('change', () => {
        analyzeButton.disabled = !stateSelect.value;
        if (!gapsComputed) return;
        if (metricsArePrecomputed(getDriveTimeMinutes())) {
            updateAnalysis();
        } else {
            invalidateGaps();
        }
    });

    // "How to read the map" sits at the bottom of the sidebar; when opened, scroll so its content is visible.
    const explainer = document.getElementById('gap-explainer');
    if (explainer) {
        explainer.addEventListener('toggle', () => {
            if (!explainer.open) return;
            const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            explainer.closest('.sidebar-section').scrollIntoView({
                behavior: reduceMotion ? 'auto' : 'smooth',
                block: 'nearest'
            });
        });
    }

    // Compare states stays open while the sidebar is usable: when the slider is released, rebuild the
    // table (header, tooltips and numbers) for the new drive time. Only with precomputed results; a live
    // OSRM rebuild takes many minutes, so in that mode the table keeps the drive time shown in its title.
    driveTimeSlider.addEventListener('change', () => {
        const dialogOpen = !document.getElementById('dashboard-modal').classList.contains('d-none');
        if (dialogOpen && document.getElementById('metrics-table-body') && metricsArePrecomputed(getDriveTimeMinutes())) {
            createMetricsTable();
        }
    });

    // Map layer toggles — pure show/hide, no recompute.
    ['layer-walmarts', 'layer-hospitals', 'layer-linac', 'layer-gaps'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) {
            el.addEventListener('change', () => {
                applyLayerVisibility();
                updateLegend();
                updateLocationList();
            });
        }
    });

    // Only update analysis when analyze button is clicked
    analyzeButton.addEventListener('click', updateAnalysis);
    
    // Remove automatic updates on slider and city changes
    // radiusSlider.addEventListener('change', updateAnalysis);
    // citySelect.addEventListener('change', updateAnalysis);

    // Add toggle button listeners
    document.getElementById('walmart-toggle').addEventListener('change', updateLocationList);
    document.getElementById('linac-toggle').addEventListener('change', updateLocationList);

    // Update dashboard button click handler
    document.getElementById('dashboard-button').addEventListener('click', async () => {
        const selectedState = document.getElementById('state').value;
        const minutes = getDriveTimeMinutes();
        
        // Reset the modal content back to the dashboard view
        const modalContent = document.getElementById('dashboard-modal');
        modalContent.innerHTML = `
            <div class="dialog-header">
                <h2 class="dialog-title" id="dashboard-title">State summary</h2>
                <button type="button" class="btn-close" id="close-modal" aria-label="Close"></button>
            </div>
            <div class="dialog-body">
                <div id="modal-dashboard-metrics" class="dashboard-grid"></div>
            </div>
        `;
        document.getElementById('close-modal').addEventListener('click', closeDialog);

        const dashboardTitle = document.getElementById('dashboard-title');
        // Update title with selected state
        dashboardTitle.textContent = summaryLabel(selectedState);

        // Show loading state in modal
        document.getElementById('modal-dashboard-metrics').innerHTML = DIALOG_LOADING_HTML;
        
        // Show the modal
        document.getElementById('modal-overlay').classList.remove('d-none');
        document.getElementById('dashboard-modal').classList.remove('d-none');

        // Fetch and display metrics for the current state
        try {
            const response = await fetch(
                `/api/metrics?state=${encodeURIComponent(selectedState)}&driveTimeMinutes=${encodeURIComponent(minutes)}`
            );
            const metrics = await parseJsonOrThrow(response);

            document.getElementById('modal-dashboard-metrics').innerHTML = formatDashboardCardsHTML(
                metrics,
                minutes
            );
        } catch (error) {
            console.error('Error fetching metrics:', error);
            document.getElementById('modal-dashboard-metrics').innerHTML = dialogErrorHTML(
                `Couldn't load metrics: ${error.message || error}`
            );
        }
    });

    document.getElementById('close-modal').addEventListener('click', closeDialog);
    document.getElementById('modal-overlay').addEventListener('click', closeDialog);
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        if (aboutIsOpen()) closeAbout();
        else if (!document.getElementById('dashboard-modal').classList.contains('d-none')) closeDialog();
    });

    // Add table view button listener
    document.getElementById('table-view-button').addEventListener('click', () => {
        document.getElementById('modal-overlay').classList.remove('d-none');
        document.getElementById('dashboard-modal').classList.remove('d-none');
        createMetricsTable();
    });
}

// Update clearMap function
function clearMap() {
    markerAddQueue = [];
    walmartMarkers.forEach((marker) => marker.remove());
    linacMarkers.forEach((marker) => marker.remove());
    hospitalMarkers.forEach((marker) => marker.remove());
    walmartMarkers = [];
    linacMarkers = [];
    hospitalMarkers = [];
}

// Update map markers
function updateMapMarkers(data) {
    const selectedCity = document.getElementById('city').value;

    if (selectedCity && selectedCity !== 'all' && data.cityCenter.length > 0) {
        const selectedLocation = data.cityCenter[0];

        console.log('Selected city center:', selectedLocation);

        const lonRaw = selectedLocation.Longitude != null ? selectedLocation.Longitude : selectedLocation.Longtitude;
        if (!selectedLocation.Latitude || lonRaw == null) {
            console.error('Invalid city center coordinates:', selectedLocation);
            return;
        }

        const lat = parseFloat(selectedLocation.Latitude);
        const lng = parseFloat(lonRaw);
        map.setView([lat, lng], 10);
    }
}

// Update displayMetrics function
function displayMetrics(metrics) {
    // Don't do anything if we're in table view
    const tableViewActive = document.getElementById('metrics-table-body') !== null;
    if (tableViewActive) {
        return;
    }

    // Only update the modal metrics
    const modalMetricsContainer = document.getElementById('modal-dashboard-metrics');
    if (!modalMetricsContainer) {
        return;
    }
    
    if (metrics) {
        const minutes = getDriveTimeMinutes();
        modalMetricsContainer.innerHTML = formatDashboardCardsHTML(metrics, minutes);
    } else {
        modalMetricsContainer.innerHTML = '';
    }
}

// Fetch and populate cities dropdown
async function populateCityDropdown() {
    try {
        const response = await fetch('/api/cities');
        const cities = await response.json();
        
        const citySelect = document.getElementById('city');
        cities.forEach(city => {
            const option = document.createElement('option');
            option.value = city;  // This is correct as it uses the Cities property from LINAC data
            option.textContent = city;
            citySelect.appendChild(option);
        });
    } catch (error) {
        console.error('Error loading cities:', error);
    }
}

// Update dashboard metrics
async function updateDashboardMetrics() {
    try {
        const minutes = getDriveTimeMinutes();
        const state = document.getElementById('state').value;
        
        const response = await fetch(
            `/api/metrics?state=${encodeURIComponent(state)}&driveTimeMinutes=${encodeURIComponent(minutes)}`
        );
        const metrics = await parseJsonOrThrow(response);

        displayMetrics(metrics);
    } catch (error) {
        console.error('Error updating metrics:', error);
        const mEl = document.getElementById('modal-dashboard-metrics');
        if (mEl) {
            mEl.innerHTML = dialogErrorHTML(String(error.message || error));
        }
    }
}

// Update map data
async function updateMapData() {
    try {
        const minutes = getDriveTimeMinutes();
        const city = document.getElementById('city').value;
        
        const response = await fetch(`/api/map-data?driveTimeMinutes=${encodeURIComponent(minutes)}&city=${city}`);
        const data = await response.json();
        
        updateMapMarkers(data);
    } catch (error) {
        console.error('Error updating map:', error);
    }
}

// Add these functions to handle loading states
function showLoading() {
    // Create and show the loading overlay
    const overlay = document.createElement('div');
    overlay.id = 'loading-overlay';
    overlay.innerHTML = `
        <div class="spinner-border" role="status">
            <span class="visually-hidden">Loading...</span>
        </div>
    `;
    document.body.appendChild(overlay);
}

/**
 * Loading overlay for Run Analysis. A single OSRM request gives no real sub-progress, so the bar
 * eases toward ~95% while the request is in flight and jumps to 100% on completion. Returns a
 * handle with finish() to call once the work is done.
 */
function showAnalysisLoading(note) {
    const existing = document.getElementById('loading-overlay');
    if (existing) existing.remove();

    const message = note || 'Running intensive OSRM drive-time calculations — this can take a minute or two.';

    const overlay = document.createElement('div');
    overlay.id = 'loading-overlay';
    overlay.innerHTML = `
        <div class="analysis-loading">
            <div id="analysis-progress-label" class="analysis-progress-label">0%</div>
            <div class="progress" role="progressbar" aria-label="Analysis progress">
                <div id="analysis-progress-bar" class="progress-bar" style="width: 0%"></div>
            </div>
            <div class="analysis-loading-note">${message}</div>
        </div>
    `;
    document.body.appendChild(overlay);

    const bar = overlay.querySelector('#analysis-progress-bar');
    const label = overlay.querySelector('#analysis-progress-label');
    let pct = 0;
    let done = false;

    const timer = setInterval(() => {
        if (done) return;
        // Ease toward 95% (slows as it approaches), then hold until finish().
        pct += Math.max(0.4, (95 - pct) * 0.05);
        if (pct > 95) pct = 95;
        if (bar) bar.style.width = `${pct}%`;
        if (label) label.textContent = `${Math.round(pct)}%`;
    }, 200);

    return {
        finish() {
            if (done) return;
            done = true;
            clearInterval(timer);
            if (bar) bar.style.width = '100%';
            if (label) label.textContent = '100%';
            setTimeout(() => {
                overlay.classList.add('fade-out');
                setTimeout(() => overlay.remove(), 300);
            }, 250);
        }
    };
}

// Update hideLoading function to include a smooth transition
function hideLoading() {
    const overlay = document.getElementById('loading-overlay');
    if (overlay) {
        overlay.classList.add('fade-out');
        // Remove the overlay from DOM after fade animation
        setTimeout(() => {
            overlay.remove();
        }, 300);
    }
}

// Update populateStateDropdown to set initial US selection
async function populateStateDropdown() {
    try {
        const states = await fetchWithCacheBusting('/api/states');
        
        const stateSelect = document.getElementById('state');
        
        // Placeholder only — analysis is per state (no whole-US run), so nothing is selected at first
        // and Run Analysis stays disabled until a state is picked.
        const defaultOption = document.createElement('option');
        defaultOption.value = '';
        defaultOption.textContent = 'Select a state';
        defaultOption.disabled = true;
        stateSelect.insertBefore(defaultOption, stateSelect.firstChild);

        // Nationwide view: every state's gaps at once (served from the precomputed snapshot).
        const usOption = document.createElement('option');
        usOption.value = 'US';
        usOption.textContent = stateNames.US;
        stateSelect.appendChild(usOption);
        
        // Add all states with full names
        states.forEach(stateCode => {
            const option = document.createElement('option');
            option.value = stateCode;
            option.textContent = stateNames[stateCode] || stateCode; // Fallback to code if name not found
            stateSelect.appendChild(option);
        });

        stateSelect.value = '';
        document.getElementById('analyze').disabled = true;

        // Markers are already loaded in initializeMap → loadInitialMarkers(); do not call again here
    } catch (error) {
        console.error('Error loading states:', error);
    }
}

const US_VIEW_CENTER = L.latLng(39.8283, -98.5795);
const US_VIEW_ZOOM = 4;
/** Alaska view excludes the far-western Aleutians so the mainland fills the map. */
const AK_VIEW_BOUNDS = L.latLngBounds(L.latLng(51.214183, -179.148909), L.latLng(71.365162, -130.001476));
const ANALYSIS_FLY_SECONDS = 0.9;
let analysisRunId = 0;

/** Center + zoom that fitBounds would use (same projected-midpoint math), for an animated flyTo. */
function viewForBounds(bounds, paddingPx, maxZoom) {
    let zoom = map.getBoundsZoom(bounds, false, L.point(paddingPx * 2, paddingPx * 2));
    if (maxZoom != null) zoom = Math.min(zoom, maxZoom);
    const sw = map.project(bounds.getSouthWest(), zoom);
    const ne = map.project(bounds.getNorthEast(), zoom);
    return { center: map.unproject(sw.add(ne).divideBy(2), zoom), zoom };
}

/**
 * Fly the camera to a view with pins faded out (so the animation only moves map tiles), then fade
 * the pins back in at the destination. Resolves when the camera has arrived.
 */
function flyToAnalysisView(center, zoom) {
    const container = map.getContainer();
    return new Promise((resolve) => {
        let finished = false;
        const done = () => {
            if (finished) return;
            finished = true;
            container.classList.remove('map-flying');
            resolve();
        };
        if (map.getZoom() === zoom && map.getCenter().distanceTo(center) < 50) {
            map.setView(center, zoom, { animate: false });
            done();
            return;
        }
        container.classList.add('map-flying');
        map.once('moveend', done);
        map.flyTo(center, zoom, { duration: ANALYSIS_FLY_SECONDS });
        // Safety net in case the fly is interrupted (e.g. the user grabs the map mid-flight).
        setTimeout(done, ANALYSIS_FLY_SECONDS * 1000 + 600);
    });
}

function setAnalyzeButtonBusy(busy) {
    const btn = document.getElementById('analyze');
    if (!btn) return;
    btn.disabled = busy;
    btn.innerHTML = busy
        ? '<span class="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span>Analyzing…'
        : 'Run Analysis';
}

/**
 * Run Analysis. With precomputed results (normal case) there is no blocking overlay: the button
 * shows a small spinner while the outline and metrics load in parallel (~0.2 s), then the map
 * flies to the state and the gap pins appear as it arrives. In live OSRM mode, where a run can
 * take minutes, the progress overlay is still shown.
 */
async function updateAnalysis() {
    const state = document.getElementById('state').value;

    if (!state || state === 'all') {
        document.getElementById('locations-section').classList.add('d-none');
        return;
    }

    const runId = ++analysisRunId;
    const minutes = getDriveTimeMinutes();
    const precomputed = metricsArePrecomputed(minutes);
    let progress = null;

    try {
        if (precomputed) {
            setAnalyzeButtonBusy(true);
        } else {
            progress = showAnalysisLoading(
                state === 'US'
                    ? 'Running intensive OSRM drive-time calculations for every state — the nationwide run can take several minutes.'
                    : 'Running intensive OSRM drive-time calculations — this can take a minute or two.'
            );
        }

        // Outline and metrics are independent — fetch both at once.
        const [boundaryData, metrics] = await Promise.all([
            fetch(`/api/state-boundary/${encodeURIComponent(state)}`).then((r) => (r.ok ? r.json() : null)),
            fetch(
                `/api/metrics?state=${encodeURIComponent(state)}&driveTimeMinutes=${encodeURIComponent(minutes)}`
            ).then(parseJsonOrThrow)
        ]);
        if (runId !== analysisRunId) return; // a newer analysis started meanwhile

        const geojson = boundaryData && boundaryData[0] && boundaryData[0].geojson;
        if (state !== 'US' && !geojson) {
            throw new Error('Failed to load state boundary');
        }

        const summaryButton = document.getElementById('dashboard-button');
        summaryButton.textContent = summaryLabel(state);
        summaryButton.classList.remove('d-none');
        document.getElementById('locations-section').classList.remove('d-none');

        // Swap the outline.
        if (usBoundaryLayer) {
            map.removeLayer(usBoundaryLayer);
            usBoundaryLayer = null;
        }
        if (stateLayer) {
            map.removeLayer(stateLayer);
            stateLayer = null;
        }
        let target;
        if (state === 'US') {
            if (geojson) {
                usBoundaryLayer = L.geoJSON(geojson, {
                    style: boundaryStyle(0.04)
                }).addTo(map);
            }
            target = { center: US_VIEW_CENTER, zoom: US_VIEW_ZOOM };
        } else {
            stateLayer = L.geoJSON(geojson, {
                style: boundaryStyle(0.08)
            }).addTo(map);
            target = state === 'AK'
                ? viewForBounds(AK_VIEW_BOUNDS, 50, 5)
                : viewForBounds(stateLayer.getBounds(), 50);
        }

        // Fade pins out, then classify gaps and switch to the default analysis view (LINAC Centers +
        // LINAC Gaps on; Walmarts and Hospitals off but available) while the camera moves.
        map.getContainer().classList.add('map-flying');
        classifyWalmartGaps(metrics);
        gapsComputed = true;
        const gapsToggle = document.getElementById('layer-gaps');
        if (gapsToggle) {
            gapsToggle.disabled = false;
            gapsToggle.checked = true;
        }
        const walmartsToggle = document.getElementById('layer-walmarts');
        if (walmartsToggle) walmartsToggle.checked = false;
        const hospitalsToggle = document.getElementById('layer-hospitals');
        if (hospitalsToggle) hospitalsToggle.checked = false;
        const linacToggle = document.getElementById('layer-linac');
        if (linacToggle) linacToggle.checked = true;

        displayMetrics(metrics);
        applyLayerVisibility();
        updateLegend();
        updateLocationList();

        if (progress) progress.finish();
        if (precomputed) setAnalyzeButtonBusy(false);
        await flyToAnalysisView(target.center, target.zoom);
    } catch (error) {
        console.error('Error updating analysis:', error);
        map.getContainer().classList.remove('map-flying');
        if (progress) progress.finish();
        if (runId === analysisRunId) setAnalyzeButtonBusy(false);
    }
}

/** Sidebar list row for a marker; separate from popup markup so each can be styled on its own. */
function locationItemHTML(marker) {
    if (marker.linacData) {
        const l = marker.linacData;
        const units = Number(l['Number of LINACs']);
        const meta = Number.isFinite(units) && units > 0 ? `${units} LINAC${units === 1 ? '' : 's'}` : '';
        return `
            <div class="loc-title"><span class="swatch swatch--linac"></span>${escapePopupText(l['LINAC Name'] || 'LINAC center')}</div>
            ${meta ? `<div class="loc-meta">${meta}</div>` : ''}`;
    }
    const w = marker.walmartData || {};
    const kind = marker._popupMode === 'systemic' ? 'systemic' : marker._popupMode === 'gap' ? 'viable' : 'walmart';
    const gapLabel = kind === 'systemic' ? 'Systemic gap · ' : kind === 'viable' ? 'Viable gap · ' : '';
    const place = walmartAddressLines(w).filter(Boolean).map(escapePopupText).join(', ');
    return `
        <div class="loc-title"><span class="swatch swatch--${kind}"></span>${escapePopupText(w.name || 'Walmart')}</div>
        <div class="loc-meta">${gapLabel}${place}</div>`;
}

/** Sidebar location list: LINAC centers in the state, or the Walmarts currently visible on the map. */
function updateLocationList() {
    const listContainer = document.getElementById('location-list');
    const showWalmart = document.getElementById('walmart-toggle').checked;
    const selectedState = document.getElementById('state').value;

    // With the Walmarts layer off, only gap Walmarts are on the map (and so in this list).
    const ls = getLayerState();
    const walmartTabLabel = document.querySelector('label[for="walmart-toggle"]');
    if (walmartTabLabel) {
        walmartTabLabel.textContent = ls.gaps && !ls.walmarts ? 'Walmarts (gaps)' : 'Walmarts';
    }

    // Bucket by each row's declared state field (matches /api/metrics) rather than point-in-polygon,
    // which disagreed with the dashboard on border / mislabeled rows.
    const markers = showWalmart
        ? walmartMarkers.filter((m) => m._shown && (selectedState === 'US' || (m.walmartData && m.walmartData.state === selectedState)))
        : linacMarkers.filter((m) => selectedState === 'US' || (m.linacData && m.linacData.States === selectedState));

    const fragment = document.createDocumentFragment();
    markers.forEach((marker) => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'loc-item';
        item.innerHTML = locationItemHTML(marker);
        item.addEventListener('click', () => {
            flyMapTo(marker.getLatLng(), 12);
            marker.openPopup();
        });
        fragment.appendChild(item);
    });

    listContainer.innerHTML = markers.length ? '' : '<div class="loc-empty">None found</div>';
    listContainer.appendChild(fragment);
}

// Initialize the application
async function initializeApp() {
    // The loading overlay is already visible from the HTML
    await initializeMap();
    initializeEventListeners();
    initTooltips();
    initAbout();
    
    // Ensure dashboard button and location toggle are hidden on initial load
    document.getElementById('dashboard-button').classList.add('d-none');
    document.getElementById('locations-section').classList.add('d-none');
    
    await Promise.all([populateStateDropdown(), loadMetricsSource()]);

    // Apply the default layer toggles (Walmarts + Hospitals + LINAC Centers on, Gaps off) and
    // sync the legend to what is actually visible.
    applyLayerVisibility();
    updateLegend();
}

// Call initialization when the page loads
document.addEventListener('DOMContentLoaded', initializeApp);

// Update createMetricsTable function
function createMetricsTable() {
    const minutes = getDriveTimeMinutes();
    const defs = metricDefinitions(minutes, HOSPITAL_BACKSTOP_MINUTES, 'in the state');
    const modalContent = document.getElementById('dashboard-modal');
    modalContent.innerHTML = `
        <div class="dialog-header">
            <h2 class="dialog-title" id="dashboard-title">Compare states <span class="dialog-subtitle">· ${minutes}-min drive</span></h2>
            <div class="dialog-actions">
                <button type="button" class="button button--secondary button--sm" id="download-csv">Download CSV</button>
                <button type="button" class="button button--secondary button--sm" id="download-json">Download JSON</button>
                <button type="button" class="btn-close" id="close-modal" aria-label="Close"></button>
            </div>
        </div>
        <div class="dialog-body dialog-body--flush">
            <table class="metrics-table">
                <thead>
                    <tr>
                        <th>State</th>
                        <th class="text-end">LINAC gaps${infoTip('LINAC gaps', defs.gaps)}</th>
                        <th class="text-end"><span class="swatch swatch--viable"></span> Viable gaps${infoTip('Viable gaps', defs.viable)}</th>
                        <th class="text-end"><span class="swatch swatch--systemic"></span> Systemic gaps${infoTip('Systemic gaps', defs.systemic)}</th>
                        <th class="text-end">Walmarts${infoTip('Walmarts', defs.walmarts)}</th>
                        <th class="text-end">LINAC centers${infoTip('LINAC centers', defs.centers)}</th>
                        <th class="text-end">LINACs${infoTip('LINACs', defs.linacs)}</th>
                    </tr>
                </thead>
                <tbody id="metrics-table-body">
                    ${metricsArePrecomputed(minutes) ? '' : `
                    <tr>
                        <td colspan="7" class="table-status">
                            <div class="spinner-border" role="status"><span class="visually-hidden">Loading…</span></div>
                        </td>
                    </tr>`}
                </tbody>
            </table>
        </div>
    `;
    document.getElementById('close-modal').addEventListener('click', closeDialog);

    // Add download button listeners
    document.getElementById('download-csv').addEventListener('click', downloadMetricsCSV);
    document.getElementById('download-json').addEventListener('click', downloadMetricsJSON);

    // Populate table data
    populateTableData();
}

// Add new function to handle CSV download
function downloadMetricsCSV() {
    const minutes = getDriveTimeMinutes();
    const table = document.querySelector('.metrics-table');
    let csvContent = `State,No LINAC Within ${minutes} Min (OSRM),Viable Gap (General acute or critical access hospital ${HOSPITAL_BACKSTOP_MINUTES} min),Systemic Gap (no hospital within ${HOSPITAL_BACKSTOP_MINUTES} min),Total Walmarts,LINAC Centers,Total LINACs\n`;

    // Get all table rows
    const rows = table.querySelectorAll('tbody tr');
    
    // Convert each row to CSV
    rows.forEach((row) => {
        const cells = row.querySelectorAll('td');
        if (cells.length < 7 || row.id === 'metrics-table-loading-banner') {
            return;
        }
        const rowData = Array.from(cells)
            .map(cell => {
                // Remove commas from numbers and any special characters
                let text = cell.textContent.trim().replace(/,/g, '');
                // If the cell contains numbers, return as is, otherwise wrap in quotes
                return isNaN(text) ? `"${text}"` : text;
            })
            .join(',');
        csvContent += rowData + '\n';
    });

    // Create and trigger download
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    const url = URL.createObjectURL(blob);
    
    link.setAttribute('href', url);
    link.setAttribute('download', `linac-walmart-metrics-${minutes}min-osrm.csv`);
    link.style.visibility = 'hidden';
    
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
}

// Add new function to handle JSON download
function downloadMetricsJSON() {
    const minutes = getDriveTimeMinutes();
    const table = document.querySelector('.metrics-table');
    const rows = table.querySelectorAll('tbody tr');
    const jsonData = [];
    
    // Convert each row to a JSON object
    rows.forEach(row => {
        const cells = row.querySelectorAll('td');
        if (cells.length < 7 || row.id === 'metrics-table-loading-banner') {
            return;
        }
        const state = cells[0].textContent.trim();
        const walmartsOutsideRange = parseInt(cells[1].textContent.replace(/,/g, '')) || 0;
        const viableGapWalmarts = parseInt(cells[2].textContent.replace(/,/g, '')) || 0;
        const systemicGapWalmarts = parseInt(cells[3].textContent.replace(/,/g, '')) || 0;
        const totalWalmarts = parseInt(cells[4].textContent.replace(/,/g, '')) || 0;
        const linacCenters = parseInt(cells[5].textContent.replace(/,/g, '')) || 0;
        const totalLinacs = parseInt(cells[6].textContent.replace(/,/g, '')) || 0;

        jsonData.push({
            state,
            walmartsOutsideRange,
            viableGapWalmarts,
            systemicGapWalmarts,
            totalWalmarts,
            linacCenters,
            totalLinacs,
            driveTimeMinutes: parseInt(minutes, 10),
            hospitalBackstopMinutes: HOSPITAL_BACKSTOP_MINUTES
        });
    });
    
    // Create and trigger download
    const jsonString = JSON.stringify(jsonData, null, 2); // Pretty print with 2 spaces
    const blob = new Blob([jsonString], { type: 'application/json;charset=utf-8;' });
    const link = document.createElement('a');
    const url = URL.createObjectURL(blob);
    
    link.setAttribute('href', url);
    link.setAttribute('download', `linac-walmart-metrics-${minutes}min-osrm.json`);
    link.style.visibility = 'hidden';
    
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
}

function metricsTableLoadingRow(doneStates, totalStates) {
    return `
            <tr id="metrics-table-loading-banner">
                <td colspan="7" class="table-status">
                    <div class="d-flex justify-content-center align-items-center gap-2">
                        <div class="spinner-border spinner-border-sm" role="status" aria-hidden="true"></div>
                        <span>Loading state metrics <span class="num">(${doneStates} / ${totalStates})</span>…</span>
                    </div>
                    <div class="small mt-1">This can take 10–15 minutes: it runs roughly 11 million OSRM drive-time calculations across every state.</div>
                </td>
            </tr>`;
}

function sumMetricsTotals(metricsList) {
    return metricsList.reduce(
        (acc, m) => ({
            walmartsOutsideRange: acc.walmartsOutsideRange + (m.walmartsOutsideRange || 0),
            viableGapWalmarts: acc.viableGapWalmarts + (m.viableGapWalmarts || 0),
            systemicGapWalmarts: acc.systemicGapWalmarts + (m.systemicGapWalmarts || 0),
            totalWalmarts: acc.totalWalmarts + (m.totalWalmarts || 0),
            cityCentersWithinRange: acc.cityCentersWithinRange + (m.cityCentersWithinRange || 0),
            linacsWithinRange: acc.linacsWithinRange + (m.linacsWithinRange || 0),
            totalHospitals: acc.totalHospitals + (m.totalHospitals || 0)
        }),
        {
            walmartsOutsideRange: 0,
            viableGapWalmarts: 0,
            systemicGapWalmarts: 0,
            totalWalmarts: 0,
            cityCentersWithinRange: 0,
            linacsWithinRange: 0,
            totalHospitals: 0
        }
    );
}

function renderMetricsRow(st, metrics, isStrong) {
    const m = metrics;
    const n = (v) => `<td class="text-end">${(v || 0).toLocaleString()}</td>`;
    return `
        <tr${isStrong ? ' class="us-total-row"' : ''}>
            <td>${st}</td>
            ${n(m.walmartsOutsideRange)}
            ${n(m.viableGapWalmarts)}
            ${n(m.systemicGapWalmarts)}
            ${n(m.totalWalmarts)}
            ${n(m.cityCentersWithinRange)}
            ${n(m.linacsWithinRange)}
        </tr>
    `;
}

// Metrics table rows use /api/metrics (OSRM Table on server) — same logic as dashboard, not client Haversine.
async function populateTableData() {
    const tableBody = document.getElementById('metrics-table-body');
    const minutes = getDriveTimeMinutes();
    const CONCURRENCY = 3;

    try {
        const inventoryRes = await fetchWithCacheBusting('/api/hospital-inventory');
        const inventory = inventoryRes.ok ? await inventoryRes.json() : { total: 0, byState: {} };
        const inventoryByState = inventory.byState || {};

        const states = Array.from(document.getElementById('state').options)
            .map((option) => ({ value: option.value, text: option.text }))
            .filter((option) => option.value !== 'all' && option.value !== 'US' && option.value !== '')
            .sort((a, b) => a.text.localeCompare(b.text));

        for (const code of Object.keys(inventoryByState)) {
            if (!states.some((s) => s.value === code)) {
                states.push({ value: code, text: stateNames[code] || code });
            }
        }
        states.sort((a, b) => a.text.localeCompare(b.text));

        const fetchMetrics = (stateCode) =>
            fetchWithCacheBusting(
                `/api/metrics?state=${encodeURIComponent(stateCode)}&driveTimeMinutes=${encodeURIComponent(minutes)}`
            );

        console.log(`[Table] OSRM reachability per state (${minutes} min; cross-border contiguous, AK/HI isolated, PR excluded). US row = sum.`);

        // Precomputed snapshot: every state in one fast request. Falls back to the per-state
        // live OSRM loop below if the server has no usable snapshot (409) or the request fails.
        if (metricsArePrecomputed(minutes)) {
            // ~0.2 s: no loading row, the table simply appears.
            try {
                const all = await fetchWithCacheBusting(
                    `/api/metrics/states?driveTimeMinutes=${encodeURIComponent(minutes)}`
                );
                const byState = all.states || {};
                const rows = states.filter((s) => byState[s.value]);
                const list = rows.map((s) => byState[s.value]);
                tableBody.innerHTML =
                    renderMetricsRow('United States (sum)', sumMetricsTotals(list), true) +
                    rows.map((s) => renderMetricsRow(s.text, byState[s.value], false)).join('');
                console.log('[Table] Metrics table ready from precomputed snapshot.');
                return;
            } catch (error) {
                console.warn('[Table] Snapshot table unavailable; falling back to live OSRM per state.', error);
            }
        }

        let tableRows = '';
        /** @type {{ walmartsOutsideRange: number, viableGapWalmarts?: number, systemicGapWalmarts?: number, totalWalmarts: number, cityCentersWithinRange: number, linacsWithinRange: number, totalHospitals?: number }[]} */
        const metricsForTotals = [];

        tableBody.innerHTML = metricsTableLoadingRow(0, states.length);

        let doneStates = 0;
        const totalStates = states.length;
        for (let i = 0; i < states.length; i += CONCURRENCY) {
            const slice = states.slice(i, i + CONCURRENCY);
            const batch = await Promise.all(
                slice.map(async (s) => ({
                    state: s,
                    metrics: await fetchMetrics(s.value)
                }))
            );
            doneStates += batch.length;
            for (const { state: st, metrics: m } of batch) {
                tableRows += renderMetricsRow(st.text, m, false);
                metricsForTotals.push(m);
            }

            tableBody.innerHTML =
                metricsTableLoadingRow(doneStates, totalStates) +
                tableRows;
        }

        const usTotals = sumMetricsTotals(metricsForTotals);

        tableBody.innerHTML =
            renderMetricsRow('United States (sum)', usTotals, true) + tableRows;

        const sample = metricsForTotals[0];
        if (sample && !('viableGapWalmarts' in sample)) {
            console.warn(
                '[Table] /api/metrics response missing viableGapWalmarts — restart Node with latest server.js (old process omits gap split). Hard-refresh browser (Ctrl+F5).'
            );
        }

        console.log('[Table] Metrics table ready (US row summed from states).');
    } catch (error) {
        console.error('Error loading table metrics:', error);
        tableBody.innerHTML = `
            <tr>
                <td colspan="7" class="table-status table-status--error">
                    Couldn't load metrics: ${escapePopupText(error.message)}
                </td>
            </tr>
        `;
    }
}

// Add function to check dataset details
async function checkDatasetDetails() {
    try {
        const response = await fetch('/api/map-data?initial=true');
        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }
        const data = await response.json();
        
        // Extract information from the response
        const walmartCount = data.walmart ? data.walmart.length : 0;
        const linacCount = data.linac ? data.linac.length : 0;
        
        // Get first and last linac entries to check version
        const firstLinac = data.linac && data.linac.length > 0 ? data.linac[0] : null;
        const lastLinac = data.linac && data.linac.length > 0 ? data.linac[data.linac.length - 1] : null;
        
        console.log('=== Dataset Details ===');
        console.log(`Total Walmart Locations: ${walmartCount}`);
        console.log(`Total LINAC Locations: ${linacCount}`);
        if (firstLinac) {
            console.log('First LINAC Entry:');
            console.log(firstLinac);
        }
        if (lastLinac) {
            console.log('Last LINAC Entry:');
            console.log(lastLinac);
        }
        
        return {
            walmartCount,
            linacCount,
            firstLinac,
            lastLinac
        };
    } catch (error) {
        console.error('Error checking dataset details:', error);
        return null;
    }
}

// Call this function whenever you need to check dataset details
document.addEventListener('DOMContentLoaded', () => {
    // Add this to the existing DOMContentLoaded event listener
    setTimeout(() => {
        checkDatasetDetails();
    }, 1000); // Wait for 1 second after page loads
});

function legendSwatchHtml(color, label) {
    if (color === 'green') {
        return `<img src="${pinIconDataUrl(PIN_LINAC_HEX)}" alt="${label}">`;
    }
    if (color === 'hospital') {
        return `<img src="${pinIconDataUrl(PIN_HOSPITAL_HEX)}" alt="${label}">`;
    }
    if (color === 'systemic') {
        return `<img src="${pinIconDataUrl(PIN_SYSTEMIC_HEX)}" alt="${label}">`;
    }
    return `<img src="/images/markers/marker-icon-${color}.png" alt="${label}">`;
}

function legendRow(color, label, count) {
    const countCell = count != null ? `<span class="legend-count">${count.toLocaleString()}</span>` : '';
    return `
            <div class="legend-row">
                ${legendSwatchHtml(color, label)}
                <span class="legend-label">${label}</span>
                ${countCell}
            </div>`;
}

/**
 * Dynamic legend: only lists layers actually visible on the map given the current toggle states.
 * Gap entries (which are Walmarts) appear only after a state has been analyzed and the Gaps layer
 * is on, and each is labeled to make clear it is still a Walmart location. For a specific state,
 * each row also shows the total number of pins of that type in the state.
 */
function getLegendHTML() {
    const ls = getLayerState();
    const selectedState = document.getElementById('state')?.value;
    const perState = !!selectedState && selectedState !== 'US' && selectedState !== 'all' && selectedState !== '';

    const walmartCount = perState ? walmartMarkers.filter((m) => m.walmartData && m.walmartData.state === selectedState).length : null;
    const linacCount = perState ? linacMarkers.filter((m) => m.linacData && m.linacData.States === selectedState).length : null;
    const hospitalCount = perState ? hospitalMarkers.filter((m) => m.hospitalData && m.hospitalData.STATE === selectedState).length : null;
    const viableCount = perState ? gapViableCount : null;
    const systemicCount = perState ? gapSystemicCount : null;

    const rows = [];

    if (ls.walmarts) {
        rows.push(legendRow('blue', 'Walmarts', walmartCount));
    }
    if (ls.gaps && gapViableCount > 0) {
        rows.push(legendRow('red', 'Viable gaps (Walmarts)', viableCount));
    }
    if (ls.gaps && gapSystemicCount > 0) {
        rows.push(legendRow('systemic', 'Systemic gaps (Walmarts)', systemicCount));
    }
    if (ls.linac) {
        rows.push(legendRow('green', 'LINAC centers', linacCount));
    }
    if (ls.hospitals) {
        rows.push(legendRow('hospital', 'Hospitals', hospitalCount));
    }

    return rows.join('') || '<div class="legend-empty">No layers selected</div>';
}

// Function to update legend
function updateLegend() {
    if (legendControl) {
        // Remove the old legend
        map.removeControl(legendControl);
        
        // Create new legend with updated text
        legendControl = L.control({ position: 'bottomleft' });
        legendControl.onAdd = function(map) {
            const div = L.DomUtil.create('div', 'legend');
            div.innerHTML = getLegendHTML();
            return div;
        };
        legendControl.addTo(map);
    }
}