# Presence satellite references

Checked 25 November 2026 BRT. The meshes depict deployed spacecraft.

## Starlink V2 Mini

**Confirmed**

- V2 Mini is the Falcon 9 generation that entered orbit in February 2023. SpaceX’s technology page still illustrates its fleet hardware with V2 Mini renders. The newer V3 is sized for Starship, which put its first 26 V3 satellites in orbit on Flight 14. V2 Mini is the reference here for the established constellation. [Starlink technology](https://starlink.com/technology) · [SpaceX Flight 14 mission](https://www.spacex.com/launches/starship-flight-14) · [First V2 Mini launch, Space.com](https://www.space.com/spacex-starlink-launch-doubleheader-february-27)
- The bus is a shallow rectangular slab. Two broad solar wings extend from opposing sides on folding trusses and can turn relative to the bus. The deployed render shows light backsheets and the brightness report documents darkened material between the solar cells. SpaceX’s prelaunch photo shows the flat spacecraft stacked. [Deployed wings](https://starlink.com/assets-new/images/marketing/technology/technology_v2mini_backup_carousel_d.webp) · [SpaceX brightness report, pp. 3–7](https://starlink.com/public-files/BrightnessMitigationBestPracticesSatelliteOperators.pdf) · [Stack photo, Everyday Astronaut](https://everydayastronaut.com/starlink-group-6-1-falcon-9-block-5-2/)
- Five Ku-band phased arrays serve users from the planet-facing face. Three dual-band Ka/E-band gateway antennas and three intersatellite optical terminals sit on the perimeter. SpaceX depicts the light antenna deck and dark optical hardware separately. [Starlink technology](https://starlink.com/technology) · [Antenna deck](https://starlink.com/assets-new/images/marketing/technology/technology_v2mini_antennas_carousel_d.webp) · [Optical terminal](https://starlink.com/assets-new/images/marketing/technology/technology_v2mini_spacelaser_carousel_d.webp)

**Model and approximations**

- The Gen2 F9-2 dimensions transcribed from SpaceX’s filing are 4.1 × 2.7 m for the bus and 12.8 × 4.1 m for each wing. The mesh uses those footprints, an estimated 0.32 m bus depth and short wing roots for a 31.3 m model span. The legacy FCC attachment redirected to the filing portal during the check. [F9-2 dimension table](https://en.wikipedia.org/wiki/Starlink#Second_generation) · [SpaceX Gen2 filing attachment](https://licensing.fcc.gov/myibfs/download.do?attachment_key=17429628)
- Five pale tiles stand in for the phased arrays. Three antenna mounts, three dark optical faces, solid wing roots and plain solar surfaces simplify the render details. The exact terminal coordinates, wing-root width, and paint colors are estimated. The geometry uses 56 triangles.

## Starmind AI1

**Confirmed**

- SpaceX discussed the million-satellite orbital compute plan in February and confirmed the Starmind name in June. On 25 November, the FCC granted the backup and emergency telemetry, tracking, and command portion for the planned million-satellite system with conditions, and deferred part of the application. AI1 relays compute traffic through optical links to Starlink. [SpaceX update](https://www.spacex.com/updates#xai-joins-spacex) · [June announcement coverage, Space.com](https://www.space.com/space-exploration/launches-spacecraft/another-star-is-born-spacex-names-ai-megaconstellation-starmind) · [FCC order DA 26-1273](https://docs.fcc.gov/public/attachments/DA-26-1273A1.pdf)
- SpaceX publishes AI1 renders, 75 m deployed wingspan, 30 m deployed height, 210 kW of solar generation at 250 W/m² and 160 m² of deployable liquid radiators. The renders show two blue three-strip solar wings on open supports, two pale radiator banks extending in opposite directions perpendicular to the solar plane, and a compact metallic bus at their intersection. Space.com reproduces another SpaceX render in orbit. [SpaceX AI1 page](https://www.spacex.com/spacexsi/starmind) · [Overview render](https://content.spacex.com/cms-assets/assets/AI_1_1_v2_e4e64195a7.jpg) · [Thermal render](https://content.spacex.com/cms-assets/assets/AI_1_2_v2_b92c3f62a6.jpg) · [Solar render](https://content.spacex.com/cms-assets/assets/AI_1_3_v2_328ae7b826.jpg) · [August cutdown](https://content.spacex.com/cms-assets/assets/AI_Sat_v11_Cutdown_a2405bdfac.mp4) · [Orbital render, Space.com](https://www.space.com/space-exploration/launches-spacecraft/green-light-for-starmind-spacex-gets-approval-to-deploy-1-million-ai-satellites)

**Model and approximations**

- The model keeps the 75 × 30 m deployed envelope and the orthogonal wing and radiator planes. Dividing 210,000 W by 250 W/m² gives about 840 m² of cells. Six 32.7 × 4.28 m strips give that area and leave the central gap shown in the render.
- The 7.8 m radiator width is estimated from the near head-on thermal render. SpaceX gives the radiator area without a dimensioned radiator drawing, so the mesh follows the visible outline. The 3.2 × 1.2 × 9 m equipment bus, solid wing roots and finishes are estimates. The mesh uses 52 triangles and the pale radiator cross distinguishes it from Starlink.

Both models are enlarged for globe views, with nominal screen spans of 12.5 and 18 CSS pixels. The Starlink deck points down and the wings turn toward the Sun around their span. Starmind’s radiators keep their angle to its Sun-tracking wings. Near edge-on views the panels turn by up to 27° from the Sun so more of their area stays visible. SpaceX documents its own off-pointing maneuvers near the terminator. [SpaceX brightness report, pp. 7–8](https://starlink.com/public-files/BrightnessMitigationBestPracticesSatelliteOperators.pdf)
