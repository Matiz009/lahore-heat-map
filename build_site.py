"""Builds the website: python build_site.py -> public/index.html
Every number on the page is calculated here from data/, so text and data cannot disagree."""
import base64, json, os
import numpy as np
import pandas as pd

d = pd.read_csv('data/lahore_check_squares.csv')
check = json.load(open('data/lahore_check.json'))
YEARS = [f'lst_{y}' for y in range(2022, 2027)]
city = d[d.city == 1]
line = city[YEARS].quantile(0.75)                      # start of the hottest quarter, each summer
hot = (d[YEARS] >= line) & (d.city == 1).values[:, None]
assert (hot.sum(axis=1) == d.hot_summers).all()
open_land = d[(d.city == 0) & (d.built < 0.1)]         # less than 10 % buildings
top = d[d.result == 2]
assert (d.result == 2).sum() == 16 and (d.result == 1).sum() == 13 and (d.result == 0).sum() == 58 and len(city) == 466
slopes = [-np.polyfit(city.trees * 10, city[y], 1)[0] for y in YEARS]     # per 10 percentage points
quarter = pd.qcut(city.people, 4, labels=False)
crowd = city.night[quarter == 3].mean() - city.night[quarter == 0].mean()
nice = lambda v, s: float(np.ceil(v / s) * s)
max_trees, max_people = nice(city.trees.max() * 100, 10), nice(city.people.max(), 10000)
facts = {'cityDay': round(city.lst_c.mean(), 3), 'cityNight': round(city.night.mean(), 3),
         'gapDay': f'{city.lst_c.mean() - open_land.lst_c.mean():.1f}', 'gapNight': f'{city.night.mean() - open_land.night.mean():.1f}',
         'treeLow': f'{min(slopes):.1f}', 'treeHigh': f'{max(slopes):.1f}', 'crowdNight': f'{crowd:.1f}',
         'maxTrees': max_trees, 'treeTicks': list(range(0, int(max_trees) + 1, 10)),
         'maxPeople': max_people, 'peopleTicks': list(range(0, int(max_people) + 1, 10000))}
rows = [[int(r.id), r.west, r.south, r.east, r.north, round(r.lst_c, 2), round(r.night, 2), round(r.trees * 100, 1),
         round(r.built * 100, 1), int(round(r.people)), int(r.city), ''.join('1' if h else '0' for h in hot.loc[i]),
         None if pd.isna(r.result) else int(r.result)] for i, r in d.iterrows()]
names = json.load(open('data/names.json')) if os.path.exists('data/names.json') else {}

SITE = 'https://lahore-heat-map.vercel.app'            # change this if the web address changes
b64 = lambda f: base64.b64encode(open(f, 'rb').read()).decode()
page = open('template.html', encoding='utf-8').read()
for key, value in {
    'LEAFLET_CSS': open('assets/leaflet.css').read(), 'LEAFLET_JS': open('assets/leaflet.js').read().replace('//# sourceMappingURL=leaflet.js.map', ''),
    'FONT': b64('assets/schibsted.woff2'), 'SITE': SITE,
    'DATA': json.dumps(rows, separators=(',', ':')), 'FACTS': json.dumps(facts), 'NAMES': json.dumps(names, ensure_ascii=False),
    'TOP_PEOPLE': f'{round(top.people.sum(), -3):,.0f}', 'NIGHTS': str(int(check['check3_images_per_square'])),
    'MODIS': f"{check['check2_modis_day_and_landsat']['correlation']:.2f}"}.items():
    assert f'@@{key}@@' in page, key
    page = page.replace(f'@@{key}@@', value)
assert '@@' not in page
os.makedirs('public', exist_ok=True)
open('public/index.html', 'w', encoding='utf-8').write(page)
print(facts, f'{len(page) / 1024:.0f} KB')
