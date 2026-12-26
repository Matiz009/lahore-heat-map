/*******************************************************************************
 * LAHORE HEAT MAP, STEP 2: CHECK THE RESULT (Node.js, Google Earth Engine)
 *
 * Run lahore_heat.js first. This script reads its file lahore_heat_squares.csv
 * from the same folder and asks three questions about the hot squares:
 *   1. EACH SUMMER: are the same squares hot every year?
 *   2. ANOTHER SATELLITE: does MODIS (Terra) also see them as hot by day?
 *   3. NIGHT: are they still hot at night? (MODIS on the Aqua satellite)
 *
 * All values are GROUND SURFACE temperature, not air temperature.
 *
 * Run:
 *   node lahore_check.js YOUR-PROJECT-ID
 ******************************************************************************/

const fs = require('fs');
const { spawnSync } = require('child_process');
const ee = require('@google/earthengine');


// ============================================================================
// 1. SETTINGS (keep the first group the same as in lahore_heat.js)
// ============================================================================

const PROJECT_ID = process.argv.slice(2).find((a) => !a.startsWith('--'));

const BOX = [74.15, 31.35, 74.50, 31.68];  // west, south, east, north
const FIRST_YEAR = 2022;
const LAST_YEAR = 2026;
const FIRST_MONTH = 5;
const LAST_MONTH = 6;
const MIN_CLEAR = 0.8;
const UTM = 'EPSG:32643';
const STATS_SCALE = 100;    // metres
const TILE_SCALE = 4;       // use 8 or 16 if you see a memory error
const LANDSAT = ['LANDSAT/LC08/C02/T1_L2', 'LANDSAT/LC09/C02/T1_L2'];

// The rules. They were chosen BEFORE the results were known. Please do not
// change them afterwards to get a nicer answer.
const HOT = 0.75;           // "hot" = in the hottest quarter of the city squares
const MIN_SUMMERS = 4;      // hot in at least 4 of the 5 summers = steady
const MAX_ANGLE = 40;       // degrees; MODIS pixels get large and blurred beyond this

const TERRA = 'MODIS/061/MOD11A1';   // passes in the morning, like Landsat
const AQUA = 'MODIS/061/MYD11A1';    // passes after midnight


// ============================================================================
// 2. SIGN IN
// ============================================================================

// Ask the Python library for a one-hour access token, using the login that
// "earthengine authenticate" saved. No password or key is kept in this file.
function getToken() {
  const code = [
    'import ee.oauth, google.oauth2.credentials as c',
    'import google.auth.transport.requests as r',
    'k = c.Credentials(None, **ee.oauth.get_credentials_arguments())',
    'k.refresh(r.Request())',
    'print(k.token)',
  ].join('\n');
  let problem = 'Python was not found.';
  for (const python of ['python3', 'python', 'py']) {
    const run = spawnSync(python, ['-c', code], { encoding: 'utf8' });
    if (run.status === 0 && run.stdout.trim()) return run.stdout.trim();
    if (run.stderr && run.stderr.trim()) {
      problem = run.stderr.trim().split('\n').pop();
    }
  }
  throw new Error('Sign-in failed: ' + problem +
    '\nRun: python -c "import ee; ee.Authenticate(auth_mode=\'localhost\')"');
}

function start() {
  return new Promise((resolve, reject) => {
    ee.data.setAuthToken('', 'Bearer', getToken(), 3600, [], () => {
      ee.initialize(null, null, resolve,
        (e) => reject(new Error('Earth Engine did not start: ' + e)),
        null, PROJECT_ID);
    }, false);
  });
}

// Small helpers: wait for an answer from Earth Engine.
const get = (obj) => new Promise((resolve, reject) =>
  obj.evaluate((value, error) =>
    error ? reject(new Error(error)) : resolve(value)));

const tiles = (image, style) => new Promise((resolve, reject) =>
  image.getMapId(style, (map, error) =>
    error ? reject(new Error(error)) : resolve(map.urlFormat)));


// ============================================================================
// 3. ANALYSIS
// ============================================================================

// Remove cloud, then calculate ground temperature (Celsius) and greenness (NDVI).
function prepare(image) {
  // QA_PIXEL bits 0 to 4: no data, cloud edge, thin cloud, cloud, cloud shadow.
  // 31 is these five bits together. All of them must be 0.
  const clear = image.select('QA_PIXEL').bitwiseAnd(31).eq(0);
  const lst = image.select('ST_B10').multiply(0.00341802).add(149)  // Kelvin
    .subtract(273.15).rename('lst');                                // Celsius
  const red = image.select('SR_B4').multiply(0.0000275).add(-0.2);
  const nir = image.select('SR_B5').multiply(0.0000275).add(-0.2);
  const ndvi = nir.subtract(red).divide(nir.add(red)).rename('ndvi');
  return lst.addBands(ndvi).updateMask(clear).toFloat();
}

// List the images of one satellite, with the share of the box that is clear.
function listImages(id, aoi) {
  const images = ee.ImageCollection(id)
    .filterBounds(aoi)
    .filterDate(FIRST_YEAR + '-01-01', (LAST_YEAR + 1) + '-01-01')
    .filter(ee.Filter.calendarRange(FIRST_MONTH, LAST_MONTH, 'month'))
    .filter(ee.Filter.listContains('system:band_names', 'ST_B10'));  // must have temperature
  return images.map((image) => {
    // 1 where there is a temperature, 0 for cloud or outside the image
    const seen = prepare(ee.Image(image)).select('lst').mask().unmask(0, false).rename('seen');
    const share = seen.reduceRegion({
      reducer: ee.Reducer.mean(), geometry: aoi, crs: UTM, scale: 300, maxPixels: 1e9,
    }).get('seen');
    return ee.Feature(null, {
      index: image.get('system:index'), time: image.get('system:time_start'), share: share,
    });
  });
}

// One typical MODIS temperature map (Celsius). part is 'Day' or 'Night'.
function modis(id, part, name) {
  const images = ee.ImageCollection(id)
    .filterDate(FIRST_YEAR + '-01-01', (LAST_YEAR + 1) + '-01-01')
    .filter(ee.Filter.calendarRange(FIRST_MONTH, LAST_MONTH, 'month'))
    .map((image) => {
      const qc = image.select('QC_' + part);
      const good = qc.bitwiseAnd(3).lte(1)         // bits 0-1: a temperature was made
        .and(qc.bitwiseAnd(192).lte(64))           // bits 6-7: error of 2 K or less
        .and(image.select(part + '_view_angle').subtract(65).abs().lte(MAX_ANGLE));
      return image.select('LST_' + part + '_1km').multiply(0.02).subtract(273.15).rename(name)
        .addBands(image.select(part + '_view_time').multiply(0.1).rename(name + '_hour'))
        .updateMask(good).toFloat();
    });
  return images.median().addBands(images.select(name).count().toFloat().rename(name + '_count'));
}

const average = (list) => list.reduce((a, b) => a + b, 0) / list.length;

// The value that a share q of the list is below (0.5 = the middle value).
function quantile(list, q) {
  const sorted = [...list].sort((a, b) => a - b);
  const at = (sorted.length - 1) * q;
  const low = Math.floor(at);
  const high = Math.ceil(at);
  return sorted[low] + (sorted[high] - sorted[low]) * (at - low);
}

// Correlation: +1 = rise together, 0 = no link, -1 = one rises when the other falls.
function correlation(xs, ys) {
  const mx = average(xs);
  const my = average(ys);
  let xy = 0; let xx = 0; let yy = 0;
  xs.forEach((x, i) => {
    xy += (x - mx) * (ys[i] - my); xx += (x - mx) ** 2; yy += (ys[i] - my) ** 2;
  });
  return xx && yy ? xy / Math.sqrt(xx * yy) : null;
}

const round = (v, d) => (v === null || v === undefined) ? null : Number(v.toFixed(d));

// Rank correlation: compares the ORDER of the squares, from coolest to hottest.
function ranks(list) {
  const order = list.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (let i = 0; i < order.length;) {
    let j = i;
    while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j++;
    for (let k = i; k <= j; k++) out[order[k][1]] = (i + j) / 2;  // equal values share a rank
    i = j + 1;
  }
  return out;
}

// Both correlations for two columns, using squares where both have a value.
function compare(cells, a, b) {
  const ok = cells.filter((c) => c[a] !== null && c[b] !== null);
  const xs = ok.map((c) => c[a]);
  const ys = ok.map((c) => c[b]);
  return { squares: ok.length, correlation: round(correlation(xs, ys), 3),
    rank_correlation: round(correlation(ranks(xs), ranks(ys)), 3) };
}

// Read the squares made by lahore_heat.js.
function readSquares() {
  const file = 'lahore_heat_squares.csv';
  if (!fs.existsSync(file)) throw new Error(file + ' is not in this folder. Run lahore_heat.js first.');
  const [head, ...rows] = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).map((r) => r.split(','));
  return rows.map((r) => Object.fromEntries(
    head.map((name, i) => [name, r[i] === '' ? null : Number(r[i])])));
}

async function main() {
  if (!PROJECT_ID) throw new Error('Add your project ID: node lahore_check.js YOUR-PROJECT-ID');
  const cells = readSquares();
  const byId = new Map(cells.map((c) => [c.id, c]));
  await start();
  console.log('Connected to Earth Engine. Squares read: ' + cells.length);
  const aoi = ee.Geometry.Rectangle(BOX, null, false);
  const grid = ee.FeatureCollection(cells.map((c) => ee.Feature(
    ee.Geometry.Rectangle([c.west, c.south, c.east, c.north], null, false), { id: c.id })));

  // Average of each band in each square, written into the squares.
  const addTo = async (what, image, names) => {
    console.log('Calculating ' + what + ' ...');
    const table = image.reduceRegions({
      collection: grid, reducer: ee.Reducer.mean(), scale: STATS_SCALE, crs: UTM,
      tileScale: TILE_SCALE,
    }).select(['.*'], null, false);
    (await get(table)).features.forEach((f) => names.forEach((name) => {
      const v = f.properties[name];
      byId.get(f.properties.id)[name] = v === undefined ? null : v;
    }));
  };

  // --- Check 1: Landsat, each summer alone (the same clear images as in step 1) ---
  console.log('Looking for clear Landsat images ...');
  const used = [];
  for (const id of LANDSAT) {
    (await get(listImages(id, aoi))).features.forEach((f) => {
      if (round(f.properties.share, 2) >= MIN_CLEAR) {
        used.push({ id: id + '/' + f.properties.index,
          year: new Date(f.properties.time).getUTCFullYear() });
      }
    });
  }
  const years = [];
  for (let y = FIRST_YEAR; y <= LAST_YEAR; y++) if (used.some((u) => u.year === y)) years.push(y);
  const perYear = years.map((y) => used.filter((u) => u.year === y));
  console.log('Clear images: ' + years.map((y, i) => y + ': ' + perYear[i].length).join(', '));
  if (years.length < MIN_SUMMERS) throw new Error('Too few summers with clear images. Send me this output.');
  await addTo('each summer', ee.Image.cat(perYear.map((list, i) =>
    ee.ImageCollection(list.map((u) => prepare(ee.Image(u.id)))).median()
      .select('lst').rename('lst_' + years[i]))), years.map((y) => 'lst_' + y));

  // --- Checks 2 and 3: MODIS by day and at night ---
  const withExtra = (name) => [name, name + '_hour', name + '_count'];
  await addTo('MODIS by day', modis(TERRA, 'Day', 'day'), withExtra('day'));
  await addTo('MODIS at night', modis(AQUA, 'Night', 'night'), withExtra('night'));

  // --- Compare the city squares (on your computer) ---
  const city = cells.filter((c) => c.city === 1);
  const values = (name) => city.map((c) => c[name]).filter((v) => v !== null);
  const line = {};
  years.map((y) => 'lst_' + y).concat('day', 'night').forEach((n) => {
    line[n] = quantile(values(n), HOT);
  });
  const isHot = (c, n) => c[n] !== null && c[n] >= line[n];
  const nightMean = average(values('night'));
  cells.forEach((c) => {
    c.hot_summers = c.city ? years.filter((y) => isHot(c, 'lst_' + y)).length : 0;
    c.hot_day_modis = c.city && isHot(c, 'day') ? 1 : 0;
    c.hot_night = c.city && isHot(c, 'night') ? 1 : 0;
    c.night_diff = c.night === null ? null : c.night - nightMean;
    // 2 = steady by day AND hot at night, 1 = steady by day only, 0 = not steady
    c.result = !c.look_first ? null : c.hot_summers < MIN_SUMMERS ? 0 : c.hot_night ? 2 : 1;
  });
  const first = cells.filter((c) => c.look_first === 1);
  const count = (list) => ({ squares: list.length,
    people: Math.round(list.reduce((a, c) => a + (c.people || 0), 0)) });
  const pairs = [];
  years.forEach((a, i) => years.slice(i + 1).forEach((b) =>
    pairs.push({ years: a + ' and ' + b, ...compare(city, 'lst_' + a, 'lst_' + b) })));

  const results = {
    rules: { hot: 'hottest quarter of city squares', steady: 'hot in ' + MIN_SUMMERS + ' or more of ' +
      years.length + ' summers' },
    city_squares: city.length,
    clear_images: Object.fromEntries(years.map((y, i) => [y, perYear[i].length])),
    check1_summers_compared: pairs,
    check1_lowest_rank_correlation: Math.min(...pairs.map((p) => p.rank_correlation)),
    check2_modis_day_and_landsat: compare(city, 'day', 'lst_c'),
    check2_local_hour: round(average(values('day_hour')), 1),
    check2_images_per_square: round(average(values('day_count')), 0),
    check3_night_and_landsat_day: compare(city, 'night', 'lst_c'),
    check3_local_hour: round(average(values('night_hour')), 1),
    check3_images_per_square: round(average(values('night_count')), 0),
    check3_night_city_mean_c: round(nightMean, 2),
    check3_night_coolest_c: round(Math.min(...values('night')), 2),
    check3_night_hottest_c: round(Math.max(...values('night')), 2),
    check3_night_and_trees: compare(city, 'night', 'trees'),
    check3_night_and_buildings: compare(city, 'night', 'built'),
    check3_night_and_people: compare(city, 'night', 'people'),
    look_first_all: count(first),
    look_first_hot_in_n_summers: Object.fromEntries([...Array(years.length + 1).keys()].map((n) =>
      [n, first.filter((c) => c.hot_summers === n).length])),
    look_first_also_hot_in_modis_day: count(first.filter((c) => c.hot_day_modis)),
    look_first_also_hot_at_night: count(first.filter((c) => c.hot_night)),
    result_steady_day_and_hot_night: count(first.filter((c) => c.result === 2)),
    result_steady_day_only: count(first.filter((c) => c.result === 1)),
    result_not_steady: count(first.filter((c) => c.result === 0)),
    hot_night_but_not_look_first: count(city.filter((c) => c.hot_night && !c.look_first)),
  };
  fs.writeFileSync('lahore_check.json', JSON.stringify(results, null, 2));

  const extra = years.map((y) => 'lst_' + y).concat('day', 'day_count', 'night', 'night_count',
    'night_diff', 'hot_summers', 'hot_day_modis', 'hot_night', 'result');
  const columns = ['id', 'west', 'south', 'east', 'north', 'lst_c', 'diff_c', 'trees', 'built', 'people',
    'city', 'look_first'].concat(extra);
  fs.writeFileSync('lahore_check_squares.csv', [columns.join(',')].concat(cells.map((c) =>
    columns.map((n) => c[n] === null ? '' : round(c[n], 5)).join(','))).join('\n') + '\n');
  fs.writeFileSync('lahore_check.html', webPage(cells, years.length));

  console.log('\n--- RESULTS ---');
  console.log(JSON.stringify(results, null, 2));
  console.log('\nSaved: lahore_check.json, lahore_check_squares.csv, lahore_check.html');
}


// ============================================================================
// 4. WEB PAGE WITH THE MAP (no project ID inside, and it does not expire)
// ============================================================================

function webPage(cells, summers) {
  const [w, s, e, n] = BOX;
  const data = cells.map((c) => [[c.west, c.south, c.east, c.north], round(c.lst_c, 1), round(c.diff_c, 1),
    round(c.night, 1), round(c.night_diff, 1), c.city, c.hot_summers, Math.round(c.people || 0), c.result]);
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Lahore heat: day and night check</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.css">
<script src="https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.js"></script>
<style>html,body,#map{height:100%;margin:0}
.legend{background:#fff;color:#222;padding:8px 12px;font:13px sans-serif;line-height:20px;max-width:240px}
.legend i{display:inline-block;width:14px;height:14px;margin-right:8px;vertical-align:-2px;box-sizing:border-box}</style>
</head><body><div id="map"></div><script>
const map = L.map('map').fitBounds([[${s},${w}],[${n},${e}]]);
const esri = 'https://server.arcgisonline.com/ArcGIS/rest/services/';
L.tileLayer(esri + 'World_Imagery/MapServer/tile/{z}/{y}/{x}',
  {attribution: 'Background: Esri World Imagery and contributors. Data: Landsat, MODIS'}).addTo(map);
map.createPane('names').style.zIndex = 450;
map.getPane('names').style.pointerEvents = 'none';
const places = L.tileLayer(
  esri + 'Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', {pane: 'names'}).addTo(map);
const palette = ['#2166ac', '#67a9cf', '#d1e5f0', '#f7f7f7', '#fddbc7', '#ef8a62', '#b2182b'];
const dayLimits = [-4, -2, -1, 1, 2, 4];
const nightLimits = [-2, -1, -0.5, 0.5, 1, 2];
const colour = (d, limits) => palette[limits.filter((x) => d >= x).length];
const lines = {2: '#000000', 1: '#e6ab02'};   // black and yellow outlines
const night = L.layerGroup(); const day = L.layerGroup(); const result = L.layerGroup();
${JSON.stringify(data)}.forEach(([b, lst, diff, nt, nd, city, hot, people, r]) => {
  const at = [[b[1], b[0]], [b[3], b[2]]];
  const plus = (v) => (v > 0 ? '+' : '') + v;
  const text = 'Day: <b>' + (lst === null ? 'no data' : lst + ' °C</b> (' + plus(diff) + ')') + '</b><br>Night: <b>' +
    (nt === null ? 'no data' : nt + ' °C</b> (' + plus(nd) + ')') + '</b><br>People: about ' + people.toLocaleString('en') +
    (city ? '<br>Hot in ' + hot + ' of ${summers} summers' : '<br>Not a city square');
  if (diff !== null) L.rectangle(at, {stroke: false, fillColor: colour(diff, dayLimits), fillOpacity: 0.65}).bindPopup(text).addTo(day);
  if (nd !== null) L.rectangle(at, {stroke: false, fillColor: colour(nd, nightLimits), fillOpacity: 0.65}).bindPopup(text).addTo(night);
  if (r) L.rectangle(at, {color: lines[r], weight: 3, fill: false, interactive: false}).addTo(result);
});
night.addTo(map); result.addTo(map);
L.control.layers({'Night temperature': night, 'Day temperature': day},
  {'Checked squares': result, 'Place names': places}, {collapsed: false}).addTo(map);
const legend = L.control({position: 'bottomleft'});
let limits = nightLimits;
const words = () => palette.map((p, i) => '<i style="background:' + p + ';border:1px solid #999"></i>' +
  (i === 0 ? 'below ' + limits[0] : i === 6 ? limits[5] + ' and above' : limits[i - 1] + ' to ' + limits[i])).join('<br>');
const box = L.DomUtil.create('div', 'legend');
const draw = () => { box.innerHTML = '<b>' + (limits === nightLimits ? 'Night' : 'Day') + ' ground temperature</b><br>' +
  '°C against the city average<br>' + words() +
  '<br><i style="border:3px solid #000"></i>Steady by day, hot at night<br>' +
  '<i style="border:3px solid #e6ab02"></i>Steady by day only<br>' +
  '<small>May and June. Ground surface, not air temperature. Click a square.</small>'; };
legend.onAdd = () => box;
draw(); legend.addTo(map);
map.on('baselayerchange', (ev) => { limits = ev.layer === night ? nightLimits : dayLimits; draw(); });
</script></body></html>
`;
}


main().then(() => process.exit(0)).catch((e) => {
  console.error('\nERROR: ' + e.message);
  process.exit(1);
});
