# Mars terrain data

Made by `tools/mars/fetch_mola.py`. Heights are real; everything finer than
the data (ripples, small craters, rocks) is procedural, made in
`client/src/scenes/mars/terrain.js`.

- `jezero.bin`, `korolev.bin`: Mars Global Surveyor MOLA Mission Experiment
  Gridded Data Record, 128 pixels per degree (about 463 m), tiles
  `megt44n000hb.img` (Jezero) and `megt88n090hb.img` (Korolev).
  NASA / GSFC / MOLA Science Team, via the PDS Geosciences Node,
  Washington University in St. Louis:
  https://pds-geosciences.wustl.edu/mgs/mgs-m-mola-5-megdr-l3-v1/mgsl_300x/meg128/
  Data set MGS-M-MOLA-5-MEGDR-L3-V1.0 (Smith et al., 2003).
- `jezero-detail.bin`: Mars 2020 Terrain Relative Navigation CTX DTM mosaic of
  Jezero crater, 20 m per pixel, USGS Astrogeology Science Center
  (Fergason et al., 2020), from CTX images (NASA / JPL-Caltech / MSSS):
  https://planetarymaps.usgs.gov/mosaic/mars2020_trn/CTX/
  Resampled to 26 m and feathered into MOLA over its outer 2 km.

Both are public domain NASA / USGS products.

Resampling: azimuthal equidistant projection about the site origin, sphere
radius 3396 km, bicubic. Elevations are metres above the MOLA areoid.
Korolev's ice outline in `korolev.json` is derived from the MOLA profile
(the toe of the dome above the moat), not from a mapped boundary.
