# The Spot

A real 3D model of the two Queens parking lots we hang out at every night. Pick tonight's lot, tap a stall, and park your car there so the crew can see who's coming, where they're parked and when they'll get there.

| Lot | Place | Where |
| --- | --- | --- |
| **Big Lot** | Jackson Heights Shopping Center | 31st Ave & 77th St, East Elmhurst |
| **Starbucks Lot** | Tower Square Shopping Center | Northern Blvd & 51st St, Woodside |

Static site (Vite + Three.js) that runs free on GitHub Pages. The scenes are modelled in Blender from real map data.

## What you can do

- **Crews.** Each friend group gets its own code; share the invite link (**Crew → Share invite link**) and only people with it see your cars.
- **Park, then head out.** Pick a stall and a ride (sedan, SUV, coupe, pickup or bike, with your own colour and plate). Cars still on the way show as a see-through hologram with an ETA. Tap **I'm heading out** and **I'm here**, or switch on auto check-in, which uses your location only while you're on the way (never stored). When someone arrives, their car drives in off the street with headlights on.
- **Your actual car.** When one of the crew types their name, their real car parks: Fahim's Kia Telluride, Roni's Mazda CX-9, Mishu's, Robin's and Navid's Mazda CX-5s, Rafi's Toyota Grand Highlander, Apurbo's Mazda 3, Sumit's Toyota RAV4 and Moral's Honda Civic. These are detailed models at the cars' real size, in each car's real paint (Fahim's midnight blue, Navid's red, Moral's silver…), with your plate. You can still pick another colour for the night. The list lives in [`src/crew-cars.js`](src/crew-cars.js).
- **Vote** on tonight's lot; the big *N out tonight* card follows the crew.
- **Honk or flash** a friend's car: their phone beeps and their lights blink for everyone.
- **Notes on the map.** Long-press anywhere ("food truck here"); notes vanish after an hour.
- **Food runs.** Tap a store's sign to start a run; others add their order.
- **Usual spot and streaks** are remembered on your phone; **Past nights** shows who came and when; **Replay tonight** scrubs through the evening.
- **Alerts** when someone parks, arrives or honks at you, while the app is open or in the background. (True push notifications with the app closed would need a server, which GitHub Pages doesn't have.)
- **Street view** (stand in the lot, tap to walk), **photo mode** with depth of field (save or share), and a drone fly-in when it opens.

The world around the lot is live too: real weather from the LaGuardia weather station (rain with wet asphalt and puddles, snow cover, fog, breath and exhaust on cold nights), street traffic, planes landing on LGA runway 4, the Manhattan skyline at its true distance, storefronts lit only while the store is actually open (hours from OpenStreetMap, labelled on the signs), and one old sodium lamp that flickers. Sound (city hum, rain, jets, honks) is synthesised in the browser and off by default.

Try `?weather=rain`, `snow` or `fog` to preview the weather, and `?at=23` for a time of day.

## What's real and what's approximated

| Thing | Source | Accuracy |
| --- | --- | --- |
| Lot outline | NYC Planimetric Database: Parking Lot (city-surveyed from aerial photos) | Exact: 12,443 m² and 4,667 m², matching the city's records |
| Buildings + heights | OpenStreetMap (NYC building import) | Real footprints and heights |
| Streets, sidewalks, parking aisles | OpenStreetMap | Real, traced from imagery |
| Store signs | OpenStreetMap (Starbucks, Five Guys, Walgreens, AutoZone…) | Real |
| Ground + rooftops | 2024 NYS aerial photo (15 cm/pixel), draped over the ground and building roofs | Real photo, so the painted lines, curbs and sidewalks are the real ones. It also shows the cars that happened to be parked when it was taken |
| Street trees | NYC Street Tree Census | Real spot, sized by trunk diameter. Bare from November to April, leafy the rest of the year |
| Street lights | OSM lamps plus estimates every ~32 m along the streets | Approximate |
| Sun, moon, stars | Calculated for Queens at the current time, including the moon's phase | Real. The scene goes dark when it's actually dark out |
| **Stalls** | Laid out along the real aisles (2.7 m × 5.5 m, standard NYC size) | **Approximate**: no public data has individual stalls |
| Light poles | 2 from OSM, the rest spaced every ~30 m along the aisles | Approximate |
| Wall colours, brick, windows, storefronts | Shader pattern; brick or beige for homes, plainer for shops | Decorative, picked to look like the neighbourhood |

The Starbucks lot comes out a bit sparse (91 stalls) because only some of its aisles are mapped. To make the stalls exact, map them on [openstreetmap.org](https://www.openstreetmap.org) and re-run the pipeline below.

## On your phone

The Spot is built phone-first and installs like a real app (it's a PWA):

- **iPhone (Safari):** tap Share, then **Add to Home Screen**. The welcome screen shows this tip.
- **Android (Chrome):** tap **Install** at the top of the screen, or use the menu's **Install app**. Long-press the icon to jump straight to *Big Lot* or *Starbucks Lot*.
- Opens full-screen with no browser bar and fits around the notch and home bar.
- **Works with no signal:** the app, both lots and the 3D models are stored on the phone after the first visit. Tonight's claims still need a connection.
- One finger drags the map, two fingers zoom and twist. Taps don't have to hit a stall exactly; the nearest one is picked.
- "Who's out tonight" is a bottom sheet: swipe it up for the full list.
- Phones get a lighter version of the graphics (2k photo instead of 4k, smaller shadows, half-resolution glow), so it stays smooth and easy on the battery.
- When a new version is deployed, the app shows *New version ready · tap to update*.

## How it works

```
NYC Open Data + OpenStreetMap + NYS aerial photos
        │  scripts/fetch-data.mjs      → public/data/<lot>.json  (local metres, stall layout)
        ▼
     Blender
        │  blender/build_scene.py      → public/models/<lot>.glb, car_*.glb, tree_*.glb
        ▼
     Three.js  (src/)                  → night scene, clickable stalls, live "who's out tonight"
```

- `src/world.js`: the 3D scene: loads the GLB and aerial photo, trees, stall picking, cars and name tags, sun shadows, bloom.
- `src/look.js`: what makes it look real: physical sky, night sky with city glow, stars and the real moon, sky reflections, a light map of every lamp so the asphalt, cars and walls are lit where the fixtures actually are, and the brick/window/storefront shader.
- `src/main.js`: the UI: lot tabs, parking form, crew list, menu, alerts, food runs, notes, GPS check-in.
- `src/fx.js`: weather, rain/snow, traffic, planes, skyline, exhaust. `src/hours.js`: store opening hours. `src/audio.js`: synthesised sound.
- `src/store.js`: tonight's claims, using Firebase (shared) or localStorage (local mode). A "night" runs until 6 AM New York time, then the lot empties.
- `src/spots.js`: the two lots. Add a third here.
- `src/pwa.js`, `sw-template.js`, `public/manifest.webmanifest`: install and offline support. `vite.config.js` turns the template into `sw.js` at build time with the list of files to cache.

## Run it locally

```bash
npm install
npm run dev
```

Add `?at=14` to the URL to preview the lot at 2 PM, or click **Preview night**.

## Share it with the crew (free Firebase database)

Out of the box the site runs in **local mode**: claims only live in your browser. GitHub Pages can't store data, so to let everyone see each other's cars, hook up a free Firebase Realtime Database (the free Spark plan is plenty):

1. Go to <https://console.firebase.google.com>, create a project (Analytics not needed).
2. **Build → Realtime Database → Create database**, pick **us-central1**, and start in **locked mode**.
3. In the **Rules** tab, paste the contents of [`database.rules.json`](database.rules.json) and publish. (If you set this up before crews existed, paste the rules again: data now lives under `crews/<code>/nights/<date>`.)
4. Copy the database URL (looks like `https://the-spot-xxxxx-default-rtdb.firebaseio.com`).
5. In this GitHub repo: **Settings → Secrets and variables → Actions → Variables → New repository variable**: name `FIREBASE_DB_URL`, value = that URL.
6. Re-run the deploy workflow. The top-right badge switches from *Local mode* to *Live*.

There's no login. Anyone with your crew's invite link can park or move a car, which is the point. The crew code keeps groups apart but isn't a password. The rules only check that each entry looks like a real claim, vote, note or food run.

## Deploy to GitHub Pages

1. Merge into `main`.
2. **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. The `Deploy to GitHub Pages` workflow builds and publishes on every push to `main`. The site is served at `https://<user>.github.io/<repo>/`.

## Rebuild the map or the 3D models

```bash
npm run fetch-data                 # re-download lots, buildings, streets, trees, regenerate stalls
#   REFRESH_IMAGERY=1 npm run fetch-data   also re-downloads the raw aerial photos into imagery/ (not committed)
blender -b -P blender/build_scene.py   # rebuild the GLBs, and paint the parked cars out of the aerial photo → public/textures/
#   or without the Blender app:  pip install bpy && python blender/build_scene.py
```

**The crew's cars** come from CC BY models on Sketchfab (credits in [`public/models/CREDITS.md`](public/models/CREDITS.md)). Download the GLBs listed there into a folder, then:

```bash
python blender/prep_car.py <dir>/accord.glb <dir>/accord_prep.glb 0.25   # also mazda3 0.16, rav4 0.5, civic 0.075 "tire,rim"
node scripts/build-cars.mjs <dir>        # → public/models/real_*.glb: real size, front +X, ~80k triangles, meshopt + WebP
```

To add someone, add their name to `CREW_CARS` in `src/crew-cars.js`; for a new model add it to `CARS` in `scripts/build-cars.mjs`, `REAL_CARS` in `src/crew-cars.js` and the `car` pattern in `database.rules.json`.

Re-running keeps stall ids stable as long as the aisles don't change, so tonight's claims stay put. If you open the GLBs in Blender to hand-tune them (trees, a Starbucks awning, the actual cars), keep the material names. The app looks for `Aerial` and `Roof` (get the photo), `Building` (brick, windows), `LampGlow` (night lights), `Paint` and `Glass` (cars), `Bark` and `Leaves` (trees).

## Credits

Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright) (ODbL) · Lot outlines: [NYC Planimetric Database](https://data.cityofnewyork.us/d/7cgt-uhhz) and [Street Tree Census](https://data.cityofnewyork.us/d/hn5i-inap), NYC Open Data · Aerial imagery: [NYS ITS GIS Program Office](https://orthos.its.ny.gov).
