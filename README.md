# The Spot

A real 3D model of the two Queens parking lots we hang out at every night. Pick tonight's lot, tap a stall, and park your car there so the crew can see who's coming, where they're parked and when they'll get there.

| Lot | Place | Where |
| --- | --- | --- |
| **Big Lot** | Jackson Heights Shopping Center | 31st Ave & 77th St, East Elmhurst |
| **Starbucks Lot** | Tower Square Shopping Center | Northern Blvd & 51st St, Woodside |

Static site (Vite + Three.js) that runs free on GitHub Pages. The scenes are modelled in Blender from real map data.

## What's real and what's approximated

| Thing | Source | Accuracy |
| --- | --- | --- |
| Lot outline | NYC Planimetric Database: Parking Lot (city-surveyed from aerial photos) | Exact: 12,443 m² and 4,667 m², matching the city's records |
| Buildings + heights | OpenStreetMap (NYC building import) | Real footprints and heights |
| Streets, sidewalks, parking aisles | OpenStreetMap | Real, traced from imagery |
| Store signs | OpenStreetMap (Starbucks, Five Guys, Walgreens, AutoZone…) | Real |
| Sun and moon | Calculated for Queens at the current time | Real. The scene goes dark when it's actually dark out |
| **Stalls** | Laid out along the real aisles (2.7 m × 5.5 m, standard NYC size) | **Approximate**: no public data has individual stalls |
| Light poles | 2 from OSM, the rest spaced every ~30 m along the aisles | Approximate |
| Building windows | Shader pattern | Decorative |

The Starbucks lot comes out a bit sparse (84 stalls) because only some of its aisles are mapped. To make the stalls exact, map them on [openstreetmap.org](https://www.openstreetmap.org) and re-run the pipeline below.

## On your phone

The Spot is built phone-first and installs like a real app (it's a PWA):

- **iPhone (Safari):** tap Share, then **Add to Home Screen**. The welcome screen shows this tip.
- **Android (Chrome):** tap **Install** at the top of the screen, or use the menu's **Install app**. Long-press the icon to jump straight to *Big Lot* or *Starbucks Lot*.
- Opens full-screen with no browser bar and fits around the notch and home bar.
- **Works with no signal:** the app, both lots and the 3D models are stored on the phone after the first visit. Tonight's claims still need a connection.
- One finger drags the map, two fingers zoom and twist. Taps don't have to hit a stall exactly; the nearest one is picked.
- "Who's out tonight" is a bottom sheet: swipe it up for the full list.
- When a new version is deployed, the app shows *New version ready · tap to update*.

## How it works

```
NYC Open Data + OpenStreetMap
        │  scripts/fetch-data.mjs      → public/data/<lot>.json  (local metres, stall layout)
        ▼
     Blender
        │  blender/build_scene.py      → public/models/<lot>.glb, car_sedan.glb, car_suv.glb
        ▼
     Three.js  (src/)                  → night scene, clickable stalls, live "who's out tonight"
```

- `src/world.js`: the 3D scene: loads the GLB, lit windows, lamp light pools, stall picking, cars and name tags, real sun position.
- `src/main.js`: the UI: lot tabs, parking form, crew list.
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
3. In the **Rules** tab, paste the contents of [`database.rules.json`](database.rules.json) and publish.
4. Copy the database URL (looks like `https://the-spot-xxxxx-default-rtdb.firebaseio.com`).
5. In this GitHub repo: **Settings → Secrets and variables → Actions → Variables → New repository variable**: name `FIREBASE_DB_URL`, value = that URL.
6. Re-run the deploy workflow. The top-right badge switches from *Local mode* to *Live*.

There's no login. Anyone with the link can park or move a car, which is the point. The rules only check that each entry looks like a real parking claim.

## Deploy to GitHub Pages

1. Merge into `main`.
2. **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. The `Deploy to GitHub Pages` workflow builds and publishes on every push to `main`. The site is served at `https://<user>.github.io/<repo>/`.

## Rebuild the map or the 3D models

```bash
npm run fetch-data                 # re-download lots, buildings, streets, regenerate stalls
blender -b -P blender/build_scene.py   # rebuild the GLBs in Blender
#   or without the Blender app:  pip install bpy && python blender/build_scene.py
```

Re-running keeps stall ids stable as long as the aisles don't change, so tonight's claims stay put. If you open the GLBs in Blender to hand-tune them (trees, a Starbucks awning, the actual cars), keep the material names. The app looks for `Building` (lit windows), `LampGlow` (night lights) and `Paint` (car colour).

## Credits

Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright) (ODbL) · Lot outlines: [NYC Planimetric Database](https://data.cityofnewyork.us/d/7cgt-uhhz), NYC Open Data.
