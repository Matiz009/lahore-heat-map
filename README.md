# Lahore Heat Map

Which parts of Lahore have the hottest ground by day and by night, who lives there, and what trees change.

**Live map: https://lahore-heat-map.vercel.app**

![The map at night](public/share.jpg)

## Main results
Ground surface temperature in May and June, 2022 to 2026, for 1 km squares. 466 of the 1,221 squares are city squares (at least half buildings).

| | Day (about 10:36 am) | Night (about 2:30 am) |
|---|---|---|
| Average city square | 45.7 °C | 27.3 °C |
| City against open land (under 10 % buildings) | 1.5 °C hotter | 3.4 °C hotter |
| 10 percentage points more trees | 0.7 to 1.0 °C cooler, in every summer | no clear cooling |
| Most crowded quarter against least crowded | 0.5 °C hotter | 1.9 °C hotter |

**Day heat and night heat are in different places** (correlation 0.16 between city squares).

**16 priority squares, about 572,000 people.** At first, 87 squares looked very hot by day with few trees. The rules below were fixed before the check was run:

1. In the hottest quarter of city squares in at least 4 of 5 summers: 29 of the 87 passed.
2. Also in the hottest quarter at night: 16 passed.

## Limits
- This is the temperature of the ground and roofs, **not air temperature**. It has not been compared with weather stations.
- These are links, not proof of cause. Greener squares can differ in other ways too. Trees alone explain about 37 % of the day differences between city squares.
- MODIS pixels are about 1 km wide, so the night map cannot show small parks or streets.
- The summers do not agree perfectly: rank correlation between two summers is 0.42 to 0.74.
- Population is a 2020 estimate, and trees and buildings are from 2021.

## Data
| Use | Google Earth Engine dataset |
|---|---|
| Day temperature | `LANDSAT/LC08/C02/T1_L2`, `LANDSAT/LC09/C02/T1_L2` (29 clear images) |
| Check of day temperature | `MODIS/061/MOD11A1` (correlation 0.67) |
| Night temperature | `MODIS/061/MYD11A1` |
| Trees and buildings | `ESA/WorldCover/v200` |
| People | `JRC/GHSL/P2023A/GHS_POP/2020` |

## Run it yourself
You need Node.js 18 or newer, Python, and a Google Cloud project with Earth Engine turned on.

```
npm install
pip install earthengine-api -r requirements.txt
python -c "import ee; ee.Authenticate(auth_mode='localhost')"

node lahore_heat.js YOUR-PROJECT-ID     # step 1: the heat map and 1 km squares
node lahore_check.js YOUR-PROJECT-ID    # step 2: each summer, MODIS and night
```
Copy the new `lahore_heat*` and `lahore_check*` CSV and JSON files into `data/`, then run `python build_site.py` to rebuild `public/index.html`. The numbers in the charts, map and main text are calculated from `data/`.

Do not publish `lahore_heat.html`: it contains your project ID.

## Files
- `lahore_heat.js`, `lahore_check.js`: the two Earth Engine steps
- `data/`: results for every square
- `template.html`, `build_site.py`, `assets/`: the website source
- `public/`: the finished website

Made by Mati ul Rehman, Lahore. Map library: Leaflet. Font: Schibsted Grotesk (SIL Open Font License). Background map: Esri.
