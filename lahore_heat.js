/*******************************************************************************
 * LAHORE HEAT MAP, STEP 1 (Node.js, Google Earth Engine)
 *
 * Shows which parts of Lahore have the hottest ground in May and June:
 *   1. Takes Landsat 8 and 9 images from May and June, 2022 to 2026.
 *   2. Keeps only days when most of the area was free of cloud.
 *   3. Makes one typical (median) ground temperature map.
 *   4. Splits the area into squares of about 1 km and adds trees, buildings and people.
 *
 * IMPORTANT: this is the temperature of the GROUND SURFACE at the time the
 * satellite passes, not the air temperature that people feel.
 *
 * Run:
 *   node lahore_heat.js YOUR-PROJECT-ID
 ******************************************************************************/

const fs = require('fs');
const { spawnSync } = require('child_process');
const ee = require('@google/earthengine');


// ============================================================================
// 1. SETTINGS (change values only here)
// ============================================================================

const PROJECT_ID = process.argv.slice(2).find((a) => !a.startsWith('--'));

const BOX = [74.15, 31.35, 74.50, 31.68];  // west, south, east, north
const FIRST_YEAR = 2022;                   // first summer with Landsat 8 and 9
const LAST_YEAR = 2026;
const FIRST_MONTH = 5;                     // May
const LAST_MONTH = 6;                      // June (the monsoon clouds come later)
const MIN_CLEAR = 0.8;      // keep an image if 80 % of the box is free of cloud

const CELL_LAT = 0.00902;   // degrees; about 1 km north to south
const CELL_LON = 0.01053;   // degrees; about 1 km west to east at Lahore

const CITY_BUILT = 0.5;     // a "city square" has at least 50 % buildings
const UTM = 'EPSG:32643';   // UTM zone 43N
const STATS_SCALE = 100;    // metres, for temperature and people
const COVER_SCALE = 30;     // metres, for trees and buildings
const TILE_SCALE = 4;       // use 8 or 16 if you see a memory error

const LANDSAT = ['LANDSAT/LC08/C02/T1_L2', 'LANDSAT/LC09/C02/T1_L2'];
const COVER_NAMES = { 10: 'Trees', 20: 'Shrubs', 30: 'Grass', 40: 'Cropland', 50: 'Buildings',
  60: 'Bare ground', 70: 'Snow', 80: 'Water', 90: 'Wetland', 95: 'Mangroves', 100: 'Moss' };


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

// Make squares of about 1 km. This runs on your computer.
function makeCells() {
  const [w, s, e, n] = BOX;
  const cells = [];
  const nx = Math.round((e - w) / CELL_LON);
  const ny = Math.round((n - s) / CELL_LAT);
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const west = w + x * CELL_LON;
      const south = s + y * CELL_LAT;
      cells.push({ id: y * nx + x,
        box: [west, south, west + CELL_LON, south + CELL_LAT].map((v) => Number(v.toFixed(5))) });
    }
  }
  return cells;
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

async function main() {
  if (!PROJECT_ID) throw new Error('Add your project ID: node lahore_heat.js YOUR-PROJECT-ID');
  await start();
  console.log('Connected to Earth Engine.');
  const aoi = ee.Geometry.Rectangle(BOX, null, false);

  // --- Step A: find the clear images ---
  console.log('Looking for clear Landsat images ...');
  const found = [];
  for (const id of LANDSAT) {
    const list = await get(listImages(id, aoi));
    list.features.forEach((f) => found.push({
      id: id + '/' + f.properties.index,
      satellite: id.includes('LC08') ? 'Landsat 8' : 'Landsat 9',
      // Pakistan time is 5 hours ahead of UTC
      local: new Date(f.properties.time + 5 * 3600e3).toISOString().slice(0, 16).replace('T', ' '),
      clear: round(f.properties.share, 2),
    }));
  }
  found.sort((a, b) => a.local.localeCompare(b.local));
  const used = found.filter((f) => f.clear >= MIN_CLEAR);
  console.log('Images found: ' + found.length + ', clear enough to use: ' + used.length);
  used.forEach((u) => console.log('  ' + u.local + ' (Pakistan time)  ' + u.satellite +
    '  ' + Math.round(u.clear * 100) + ' % clear'));
  if (used.length < 3) {
    throw new Error('Fewer than 3 clear images. Set MIN_CLEAR to 0.6 and run again.');
  }
  for (let y = FIRST_YEAR; y <= LAST_YEAR; y++) {
    if (!used.some((u) => u.local.startsWith(String(y)))) {
      console.log('  NOTE: no clear image in ' + y + ', so that year is not in the map.');
    }
  }

  // --- Step B: one typical map. The median ignores a single unusual day ---
  const typical = ee.ImageCollection(used.map((u) => prepare(ee.Image(u.id)))).median();
  const lst = typical.select('lst');

  // --- Step C: what covers the ground, and where people live ---
  const cover = ee.ImageCollection('ESA/WorldCover/v200').first().select('Map');  // year 2021
  const shares = ee.Image.cat([
    cover.eq(10).rename('trees'), cover.eq(50).rename('built'),
    cover.eq(40).rename('crops'), cover.eq(80).rename('water')]);
  // Each pixel is 100 m x 100 m = 10,000 m2. Use people per m2, then multiply by the
  // area again, so that nobody is counted twice when the grid changes.
  const people = ee.Image('JRC/GHSL/P2023A/GHS_POP/2020').select('population_count')
    .unmask(0).divide(10000).multiply(ee.Image.pixelArea()).rename('people');

  // --- Step D: numbers for each square ---
  const cells = makeCells();
  const grid = ee.FeatureCollection(cells.map((c) =>
    ee.Feature(ee.Geometry.Rectangle(c.box, null, false), { id: c.id })));
  const perCell = (image, reducer, scale) => image.reduceRegions({
    collection: grid, reducer: reducer, scale: scale, crs: UTM, tileScale: TILE_SCALE,
  }).select(['.*'], null, false);          // false = do not send the shapes back
  const addTo = async (what, table, names) => {
    console.log('Calculating ' + what + ' for ' + cells.length + ' squares ...');
    (await get(table)).features.forEach((f) => {
      const cell = cells[f.properties.id];
      Object.entries(names).forEach(([from, to]) => {
        const v = f.properties[from];
        cell[to] = v === undefined ? null : v;
      });
    });
  };
  await addTo('ground temperature', perCell(typical, ee.Reducer.mean(), STATS_SCALE),
    { lst: 'lst', ndvi: 'ndvi' });
  await addTo('trees and buildings', perCell(shares, ee.Reducer.mean(), COVER_SCALE),
    { trees: 'trees', built: 'built', crops: 'crops', water: 'water' });
  await addTo('people', perCell(people, ee.Reducer.sum(), STATS_SCALE), { sum: 'people' });

  console.log('Calculating temperature for each type of ground ...');
  const byCover = await get(lst.addBands(cover).reduceRegion({
    reducer: ee.Reducer.mean().group({ groupField: 1, groupName: 'cover' }),
    geometry: aoi, crs: UTM, scale: COVER_SCALE, maxPixels: 1e9, tileScale: TILE_SCALE,
  }));

  // --- Step E: compare the city squares (on your computer) ---
  const city = cells.filter((c) => c.lst !== null && c.built >= CITY_BUILT);
  if (city.length < 10) throw new Error('Fewer than 10 city squares were found. Send me this output.');
  const temps = city.map((c) => c.lst);
  const cityMean = average(temps);
  const hotLine = quantile(temps, 0.75);
  const treeLine = quantile(city.map((c) => c.trees), 0.5);
  cells.forEach((c) => {
    c.city = city.includes(c);
    c.diff = c.lst === null ? null : c.lst - cityMean;
    // Look here first: city square + hottest quarter + fewer trees than the middle square
    c.first = c.city && c.lst >= hotLine && c.trees <= treeLine;
  });
  const first = cells.filter((c) => c.first).sort((a, b) => b.people - a.people);

  // --- Results ---
  const results = {
    images_used: used.map((u) => ({ time_pakistan: u.local, satellite: u.satellite, clear: u.clear })),
    images_found: found.length,
    squares: cells.length,
    city_squares: city.length,
    city_mean_c: round(cityMean, 2),
    city_coolest_c: round(Math.min(...temps), 2),
    city_hottest_c: round(Math.max(...temps), 2),
    hottest_quarter_starts_c: round(hotLine, 2),
    middle_tree_share: round(treeLine, 4),
    temperature_by_ground_c: Object.fromEntries(
      byCover.groups.map((g) => [COVER_NAMES[g.cover] || g.cover, round(g.mean, 2)])),
    correlation_city_temperature_and_trees: round(correlation(city.map((c) => c.trees), temps), 3),
    correlation_city_temperature_and_ndvi: round(correlation(city.map((c) => c.ndvi), temps), 3),
    correlation_city_temperature_and_buildings: round(correlation(city.map((c) => c.built), temps), 3),
    people_in_box: Math.round(cells.reduce((a, c) => a + (c.people || 0), 0)),
    look_first_squares: first.length,
    look_first_people: Math.round(first.reduce((a, c) => a + c.people, 0)),
    look_first_top10: first.slice(0, 10).map((c) => ({
      lat: round((c.box[1] + c.box[3]) / 2, 4), lon: round((c.box[0] + c.box[2]) / 2, 4),
      lst_c: round(c.lst, 1), trees: round(c.trees, 3), people: Math.round(c.people) })),
  };
  fs.writeFileSync('lahore_heat.json', JSON.stringify(results, null, 2));

  const columns = ['id', 'west', 'south', 'east', 'north', 'lst_c', 'diff_c', 'ndvi', 'trees',
    'built', 'crops', 'water', 'people', 'city', 'look_first'];
  fs.writeFileSync('lahore_heat_squares.csv', [columns.join(',')].concat(cells.map((c) =>
    [c.id, ...c.box, round(c.lst, 3), round(c.diff, 3), round(c.ndvi, 4), round(c.trees, 4),
      round(c.built, 4), round(c.crops, 4), round(c.water, 4), round(c.people, 1),
      c.city ? 1 : 0, c.first ? 1 : 0].map((v) => v === null ? '' : v).join(','))).join('\n') + '\n');

  // --- Web map ---
  const style = { min: round(quantile(temps, 0.02) - 4, 1), max: round(quantile(temps, 0.98) + 4, 1),
    palette: ['2166ac', '92c5de', 'f7f7f7', 'f4a582', 'b2182b'] };
  const url = await tiles(lst.clip(aoi), style);
  fs.writeFileSync('lahore_heat.html', webPage(cells, url, style));

  console.log('\n--- RESULTS ---');
  console.log(JSON.stringify(results, null, 2));
  console.log('\nSaved: lahore_heat.json, lahore_heat_squares.csv, lahore_heat.html');
  console.log('Open lahore_heat.html today: the detailed layer stops working after some hours.');
}


// ============================================================================
// 4. WEB PAGE WITH THE MAP (uses the free Leaflet map library)
// ============================================================================

function webPage(cells, url, style) {
  const [w, s, e, n] = BOX;
  const data = cells.filter((c) => c.lst !== null).map((c) => [c.box, round(c.lst, 1),
    round(c.diff, 1), Math.round(c.trees * 100), Math.round(c.built * 100),
    Math.round(c.people), c.city ? 1 : 0, c.first ? 1 : 0]);
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Lahore ground temperature</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.css">
<script src="https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.js"></script>
<style>html,body,#map{height:100%;margin:0}
.legend{background:#fff;color:#222;padding:8px 12px;font:13px sans-serif;line-height:20px;max-width:230px}
.legend i{display:inline-block;width:14px;height:14px;margin-right:8px;vertical-align:-2px;box-sizing:border-box}</style>
</head><body><div id="map"></div><script>
const map = L.map('map').fitBounds([[${s},${w}],[${n},${e}]]);
const esri = 'https://server.arcgisonline.com/ArcGIS/rest/services/';
L.tileLayer(esri + 'World_Imagery/MapServer/tile/{z}/{y}/{x}',
  {attribution: 'Background: Esri World Imagery and contributors'}).addTo(map);
map.createPane('names').style.zIndex = 450;
map.getPane('names').style.pointerEvents = 'none';
const places = L.tileLayer(
  esri + 'Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', {pane: 'names'}).addTo(map);
const steps = [[-4, '#2166ac', 'more than 4 cooler'], [-2, '#67a9cf', '2 to 4 cooler'],
  [-1, '#d1e5f0', '1 to 2 cooler'], [1, '#f7f7f7', 'within 1'], [2, '#fddbc7', '1 to 2 hotter'],
  [4, '#ef8a62', '2 to 4 hotter'], [Infinity, '#b2182b', 'more than 4 hotter']];
const colour = (d) => steps.find((s) => d < s[0])[1];
const squares = L.layerGroup();
const first = L.layerGroup();
${JSON.stringify(data)}.forEach(([b, lst, diff, trees, built, people, city, look]) => {
  const at = [[b[1], b[0]], [b[3], b[2]]];
  const text = '<b>' + lst + ' °C</b> ground temperature<br>' + (diff > 0 ? '+' : '') + diff +
    ' °C against the city average<br>Trees: ' + trees + ' %, buildings: ' + built + ' %<br>People: about ' +
    people.toLocaleString('en') + (city ? '' : '<br>Not a city square');
  L.rectangle(at, {stroke: false, fillColor: colour(diff), fillOpacity: 0.65}).bindPopup(text).addTo(squares);
  if (look) L.rectangle(at, {color: '#000', weight: 2, fill: false, interactive: false}).addTo(first);
});
squares.addTo(map); first.addTo(map);
const detail = L.tileLayer(${JSON.stringify(url)}, {attribution: 'Landsat 8 and 9 (USGS), Google Earth Engine'});
L.control.layers(null, {'1 km squares': squares, 'Look here first': first,
  'Detailed temperature (${style.min} to ${style.max} °C)': detail, 'Place names': places}, {collapsed: false}).addTo(map);
const legend = L.control({position: 'bottomleft'});
legend.onAdd = () => {
  const div = L.DomUtil.create('div', 'legend');
  div.innerHTML = '<b>Ground temperature, May and June</b><br>°C against the city average<br>' +
    steps.map((s) => '<i style="background:' + s[1] + ';border:1px solid #999"></i>' + s[2]).join('<br>') +
    '<br><i style="border:2px solid #000"></i>Look here first: hot, few trees<br>' +
    '<small>Ground surface at the satellite pass, not air temperature. Click a square.</small>';
  return div;
};
legend.addTo(map);
</script></body></html>
`;
}


main().then(() => process.exit(0)).catch((e) => {
  console.error('\nERROR: ' + e.message);
  process.exit(1);
});
