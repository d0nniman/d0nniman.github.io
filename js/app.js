// ============================================================
// КОНВЕРТЕР МАРШРУТОВ В GPX
// ============================================================

const SPEEDS = { foot: 1.4, bike: 4.2, car: 16.7 };

const OSM_ROUTING_URLS = {
    foot: 'https://routing.openstreetmap.de/routed-foot/route/v1/foot/',
    bike: 'https://routing.openstreetmap.de/routed-bike/route/v1/bike/',
    car: 'https://routing.openstreetmap.de/routed-car/route/v1/driving/'
};

const PROFILE_DESCRIPTIONS = {
    foot: 'пешком (тропинки, тротуары, парки)',
    bike: 'на велосипеде (велодорожки, тропинки)',
    car: 'на автомобиле (дороги)'
};

let warnings = [];
let currentGpxLayer = null;
let map = null;
let rageTimeout = null; // Для очистки таймера пасхалки
let glitchInterval = null; // Для очистки интервала глитчей

// --- Утилиты ---
function setText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
}

function addWarning(message) {
    warnings.push(message);
    console.warn('⚠️ WARNING:', message);
}

function showWarnings() {
    const warningBox = document.getElementById('warningBox');
    if (warnings.length > 0 && warningBox) {
        warningBox.innerHTML = '<strong>⚠️ Предупреждения:</strong><br>' +
            warnings.map(w => '• ' + w).join('<br>');
        warningBox.style.display = 'block';
    }
}

function clearWarnings() {
    warnings = [];
    const warningBox = document.getElementById('warningBox');
    if (warningBox) {
        warningBox.style.display = 'none';
        warningBox.innerHTML = '';
    }
}

// --- Проверка валидности ссылки ---
function isValidMapUrl(url) {
    const lowerUrl = url.toLowerCase();
    return (
        lowerUrl.includes('yandex.ru/maps') ||
        lowerUrl.includes('yandex.com/maps') ||
        lowerUrl.includes('google.com/maps') ||
        lowerUrl.includes('goo.gl/maps')
    );
}

// --- Парсинг координат из URL ---
function extractCoordinates(url) {
    const decodedUrl = decodeURIComponent(url);
    const points = [];
    const seen = new Set();

    const rtextMatch = decodedUrl.match(/[?&]rtext=([^&]+)/);
    if (rtextMatch) {
        const rtextValue = rtextMatch[1];
        const segments = rtextValue.split('~');
        for (const segment of segments) {
            if (!segment) continue;
            const coords = segment.split(',');
            if (coords.length === 2) {
                const lat = parseFloat(coords[0]);
                const lon = parseFloat(coords[1]);

                if (!isNaN(lat) && !isNaN(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
                    const key = `${lat.toFixed(5)},${lon.toFixed(5)}`;
                    if (!seen.has(key)) {
                        seen.add(key);
                        points.push({ lat, lon });
                    }
                }
            }
        }
        if (points.length >= 2) {
            return points;
        }
    }

    const regex = /(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)/g;
    const matches = [...decodedUrl.matchAll(regex)];
    for (const match of matches) {
        const lat = parseFloat(match[1]);
        const lon = parseFloat(match[2]);
        if (!isNaN(lat) && !isNaN(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
            const key = `${lat.toFixed(5)},${lon.toFixed(5)}`;
            if (!seen.has(key)) {
                seen.add(key);
                points.push({ lat, lon });
            }
        }
    }
    return points;
}

// --- Запрос маршрута к официальному API OSM ---
async function getRoute(points, profile) {
    if (points.length < 2) throw new Error('Нужно минимум 2 точки для построения маршрута');
    
    const baseUrl = OSM_ROUTING_URLS[profile] || OSM_ROUTING_URLS.car;
    const coordinates = points.map(p => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`).join(';');
    const url = `${baseUrl}${coordinates}?overview=full&geometries=geojson&alternatives=false`;

    try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 15000);
        const response = await fetch(url, { signal: controller.signal });
        clearTimeout(timeoutId);
        
        if (!response.ok) {
            if (response.status === 400) {
                throw new Error('Маршрут слишком длинный для выбранного метода передвижения. Попробуйте другой метод.');
            }
            throw new Error(`Сервер маршрутизации вернул ошибку: ${response.status}`);
        }
        
        const data = await response.json();
        
        if (!data.routes || data.routes.length === 0) {
            throw new Error('Маршрут не найден. Проверьте, что точки находятся на суше и доступны для выбранного транспорта.');
        }
        
        return {
            geometry: data.routes[0].geometry,
            distance: data.routes[0].distance
        };
    } catch (error) {
        if (error.name === 'AbortError') {
            throw new Error('Превышено время ожидания ответа от сервера (15 сек). Попробуйте еще раз.');
        }
        throw error;
    }
}

// --- Интерполяция точек вдоль маршрута ---
function interpolateRoute(routeGeometry, timeInterval, speed, reportedDistance) {
    const coordinates = routeGeometry.coordinates;
    const trackPoints = [];
    const startTime = new Date();
    
    const totalDistance = reportedDistance || coordinates.reduce((sum, coord, i) => {
        if (i === 0) return 0;
        return sum + haversineDistance(
            coordinates[i-1][1], coordinates[i-1][0],
            coord[1], coord[0]
        );
    }, 0);
    
    const totalPoints = Math.max(1, Math.ceil(totalDistance / (speed * timeInterval)));
    for (let i = 0; i <= totalPoints; i++) {
        const progress = i / totalPoints;
        const point = getPointAlongRoute(coordinates, progress);
        const time = new Date(startTime.getTime() + (i * timeInterval * 1000));
        trackPoints.push({
            lat: point[1].toFixed(6),
            lon: point[0].toFixed(6),
            time: time.toISOString()
        });
    }
    return { trackPoints, totalDistance };
}

function getPointAlongRoute(coordinates, progress) {
    if (coordinates.length === 0) return [0, 0];
    if (coordinates.length === 1) return coordinates[0];
    if (progress <= 0) return coordinates[0];
    if (progress >= 1) return coordinates[coordinates.length - 1];

    const totalSegments = coordinates.length - 1;
    const targetSegment = Math.floor(progress * totalSegments);
    const segmentProgress = (progress * totalSegments) - targetSegment;
    const start = coordinates[targetSegment];
    const end = coordinates[Math.min(targetSegment + 1, coordinates.length - 1)];

    return [
        start[0] + (end[0] - start[0]) * segmentProgress,
        start[1] + (end[1] - start[1]) * segmentProgress
    ];
}

// --- Формула гаверсинуса ---
function haversineDistance(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
              Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
              Math.sin(dLon/2) * Math.sin(dLon/2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
}

// --- Генерация GPX-файла ---
function generateGPX(trackPoints, mode, interval) {
    let gpx = `<?xml version="1.0" encoding="UTF-8"?>\n`;
    gpx += `<gpx version="1.1" creator="MapToGPX-OSM" xmlns="http://www.topografix.com/GPX/1/1">\n`;
    gpx += `<metadata>\n`;
    gpx += `<name>Маршрут ${PROFILE_DESCRIPTIONS[mode] || mode}</name>\n`;
    gpx += `<desc>Режим: ${mode}, интервал: ${interval}с</desc>\n`;
    gpx += `<time>${trackPoints[0]?.time || new Date().toISOString()}</time>\n`;
    gpx += `</metadata>\n`;
    gpx += `<trk>\n`;
    gpx += `<name>Основной трек</name>\n`;
    gpx += `<trkseg>\n`;
    for (const pt of trackPoints) {
        gpx += `      <trkpt lat="${pt.lat}" lon="${pt.lon}">\n`;
        gpx += `        <time>${pt.time}</time>\n`;
        gpx += `      </trkpt>\n`;
    }
    gpx += `    </trkseg>\n  </trk>\n</gpx>`;
    return gpx;
}

// --- Главная функция конвертации ---
async function convertToGPX() {
    // Сброс предыдущих состояний и таймеров пасхалки
    if (rageTimeout) {
        clearTimeout(rageTimeout);
        rageTimeout = null;
    }
    if (glitchInterval) {
        clearInterval(glitchInterval);
        glitchInterval = null;
    }
    const existingOverlay = document.querySelector('.rage-overlay');
    if (existingOverlay) {
        existingOverlay.remove();
    }

    clearWarnings();
    const url = document.getElementById('urlInput').value.trim();
    const mode = document.getElementById('travelMode').value;
    const intervalSec = parseInt(document.getElementById('timeInterval').value) || 10;
    const errorDiv = document.getElementById('errorMsg');
    const resultBox = document.getElementById('resultBox');
    const loading = document.getElementById('loading');
    const btn = document.getElementById('convertBtn');

    errorDiv.style.display = 'none';
    errorDiv.textContent = '';
    resultBox.style.display = 'none';
    loading.style.display = 'block';
    btn.disabled = true;

    try {
        if (!url) throw new Error('Пожалуйста, вставьте ссылку');
        
        if (!isValidMapUrl(url)) {
            throw new Error('Это не Яндекс.Карты или Google Maps. Думал меня наебать? Ты, засранец вонючий? Ну, иди сюда, я тебя сам наебу, ублюдок, ЮЗВЕРЬ чертов, будь ты проклят!');
        }

        const waypoints = extractCoordinates(url);
        if (waypoints.length < 2) throw new Error('Не удалось найти минимум 2 пары координат в ссылке.');

        setText('loadingText', `1/2. Строю маршрут ${PROFILE_DESCRIPTIONS[mode]}...`);
        const route = await getRoute(waypoints, mode);

        setText('loadingText', '2/2. Генерирую GPX файл...');
        const { trackPoints, totalDistance } = interpolateRoute(route.geometry, intervalSec, SPEEDS[mode], route.distance);
        const gpx = generateGPX(trackPoints, mode, intervalSec);

        setText('waypointCount', waypoints.length);
        setText('trackPointCount', trackPoints.length);
        setText('totalDistance', (totalDistance / 1000).toFixed(2));

        const blob = new Blob([gpx], { type: 'application/gpx+xml' });
        const urlObj = URL.createObjectURL(blob);
        const downloadLink = document.getElementById('downloadLink');
        downloadLink.href = urlObj;
        downloadLink.download = `route_${mode}_${Date.now()}.gpx`;

        resultBox.style.display = 'block';
        showWarnings();

        loadGPXDirect(gpx);

    } catch (error) {
        console.error('Critical error:', error);
        
        // === ЛОГИКА ПАСХАЛКИ ===
        if (error.message.includes('Думал меня наебать')) {
            
            // 1. СРАЗУ показываем текстовую ошибку в блоке конвертера
            errorDiv.textContent = `❌ ${error.message}`;
            errorDiv.style.display = 'block';

            // 2. Через 2 секунды показываем полноэкранную пасхалку с глитчами
            rageTimeout = setTimeout(() => {
                const overlay = document.createElement('div');
                overlay.className = 'rage-overlay';
                
                const horrorImageUrl = '/images/Screenshot 2026-12-03 142939.png'; 

                overlay.innerHTML = `
                    <img src="${horrorImageUrl}" alt="Horror" onerror="this.style.display='none'">
                `;

                document.body.appendChild(overlay);
                const img = overlay.querySelector('img');

                // Мощная вибрация при появлении (для мобильных)
                if (navigator.vibrate) {
                    navigator.vibrate([500, 200, 500, 200, 1000]);
                }

                // === ХАОТИЧНЫЙ JS-ГЛИТЧ ===
                // Каждые 80мс применяем случайные трансформации
                glitchInterval = setInterval(() => {
                    const randomScale = 0.4 + Math.random() * 1.8; // От 0.4x до 2.2x
                    const randomRotate = Math.floor(Math.random() * 360) - 180; // От -180 до 180 градусов
                    const randomSkewX = Math.floor(Math.random() * 60) - 30; // Искажение по X
                    const randomSkewY = Math.floor(Math.random() * 60) - 30; // Искажение по Y
                    const isInverted = Math.random() > 0.6 ? 'invert(1) contrast(200%)' : 'none'; // Случайная инверсия цветов
                    
                    img.style.transform = `scale(${randomScale}) rotate(${randomRotate}deg) skew(${randomSkewX}deg, ${randomSkewY}deg)`;
                    img.style.filter = isInverted;
                }, 80);

                // Закрытие по клику в любом месте
                overlay.addEventListener('click', () => {
                    if (glitchInterval) {
                        clearInterval(glitchInterval);
                        glitchInterval = null;
                    }
                    overlay.remove();
                    // Сброс ошибки, чтобы можно было попробовать снова
                    errorDiv.style.display = 'none';
                    errorDiv.textContent = '';
                });

            }, 4000);

        } else {
            // Обычное отображение ошибки
            errorDiv.textContent = `❌ ${error.message}`;
            errorDiv.style.display = 'block';
        }
    } finally {
        loading.style.display = 'none';
        btn.disabled = false;
    }
}

// ============================================================
// ПРОСМОТРЩИК GPX ТРЕКОВ
// ============================================================

function initMap() {
    map = L.map('map').setView([55.75, 37.61], 5);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
        subdomains: 'abc',
        maxZoom: 19
    }).addTo(map);
}

function loadGPXDirect(gpxText) {
    if (currentGpxLayer) {
        map.removeLayer(currentGpxLayer);
    }

    const parser = new DOMParser();
    const xmlDoc = parser.parseFromString(gpxText, "text/xml");
    const trkpts = xmlDoc.getElementsByTagName("trkpt");
    const trackData = [];
    let totalDist = 0;
    let startTime = null;
    let endTime = null;

    for (let i = 0; i < trkpts.length; i++) {
        const lat = parseFloat(trkpts[i].getAttribute("lat"));
        const lon = parseFloat(trkpts[i].getAttribute("lon"));
        const timeNode = trkpts[i].getElementsByTagName("time")[0];
        const time = timeNode ? new Date(timeNode.textContent) : null;

        if (i === 0) {
            startTime = time;
        } else {
            const prev = trackData[i - 1];
            const dist = haversineDistance(prev.lat, prev.lon, lat, lon);
            totalDist += dist;
        }
        endTime = time;
        trackData.push({ lat, lon, time, dist: totalDist });
    }

    const blob = new Blob([gpxText], { type: 'application/gpx+xml' });
    const url = URL.createObjectURL(blob);

    const transparentIcon = 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>';

    currentGpxLayer = new L.GPX(url, {
        async: true,
        marker_options: {
            startIconUrl: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 12 12"><circle cx="6" cy="6" r="5" fill="%2327ae60" stroke="white" stroke-width="2"/></svg>',
            endIconUrl: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 12 12"><circle cx="6" cy="6" r="5" fill="%23e74c3c" stroke="white" stroke-width="2"/></svg>',
            shadowUrl: '',
            iconSize: [12, 12],
            iconAnchor: [6, 6]
        },
        waypoint_options: {
            iconUrl: transparentIcon,
            iconSize: [1, 1],
            iconAnchor: [0, 0]
        },
        polyline_options: {
            color: '#3498db',
            opacity: 0.8,
            weight: 4,
            lineCap: 'round'
        }
    }).on('loaded', function(e) {
        map.fitBounds(e.target.getBounds());
        URL.revokeObjectURL(url);
    }).addTo(map);

    document.getElementById('statDist').textContent = (totalDist / 1000).toFixed(2);
    document.getElementById('statPoints').textContent = trackData.length;

    if (startTime && endTime) {
        const diffMs = endTime - startTime;
        const hours = Math.floor(diffMs / 3600000);
        const mins = Math.floor((diffMs % 3600000) / 60000);
        document.getElementById('statTime').textContent = `${hours}ч ${mins}м`;
    } else {
        document.getElementById('statTime').textContent = "Н/Д";
    }

    document.getElementById('statsPanel').classList.remove('hidden');
}

function handleFile(file) {
    if (!file.name.toLowerCase().endsWith('.gpx')) {
        alert('Пожалуйста, выберите файл с расширением .gpx');
        return;
    }
    const reader = new FileReader();
    reader.onload = (e) => {
        loadGPXDirect(e.target.result);
    };
    reader.readAsText(file);
}

// ============================================================
// ИНИЦИАЛИЗАЦИЯ
// ============================================================
document.addEventListener('DOMContentLoaded', () => {
    initMap();

    document.getElementById('convertBtn').addEventListener('click', convertToGPX);

    const dropZone = document.getElementById('dropZone');
    const fileInput = document.getElementById('fileInput');

    dropZone.addEventListener('click', () => fileInput.click());
    dropZone.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropZone.classList.add('dragover');
    });
    dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
    dropZone.addEventListener('drop', (e) => {
        e.preventDefault();
        dropZone.classList.remove('dragover');
        if (e.dataTransfer.files.length) handleFile(e.dataTransfer.files[0]);
    });
    fileInput.addEventListener('change', (e) => {
        if (e.target.files.length) handleFile(e.target.files[0]);
    });

    document.querySelectorAll('.nav-link').forEach(link => {
        link.addEventListener('click', (e) => {
            const href = link.getAttribute('href');
            if (!href || !href.startsWith('#')) {
                return; 
            }
            e.preventDefault();
            const target = document.querySelector(href);
            if (target) {
                target.scrollIntoView({ behavior: 'smooth', block: 'start' });
                document.querySelectorAll('.nav-link').forEach(l => l.classList.remove('active'));
                link.classList.add('active');
            }
        });
    });
});