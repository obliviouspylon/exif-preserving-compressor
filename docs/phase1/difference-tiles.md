# Difference map drawn in tiles

Built 2026-12-24. Code: `static/js/difference-view.js`.

A gain change used to draw the whole difference map again, also when only a small part was in view. The map is now drawn in tiles of 512 x 512 image pixels. A gain change draws the tiles in view. Moving or zooming the view draws the missing tiles before the next frame shows, so a tile with the old gain is never visible.

Time to draw after a gain change, median of five, in a 1920 x 1080 window:

| Photo and zoom | Chromium, before | Chromium, now | Firefox, before | Firefox, now |
|---|---:|---:|---:|---:|
| 24 MP at 100% | 49 ms | 5 ms | 50 ms | 16 ms |
| 48 MP at 100% | 92 ms | 6 ms | 105 ms | 22 ms |
| 24 MP, whole photo in view | 49 ms | 49 ms | 80 ms | 85 ms |
| 48 MP, whole photo in view | 88 ms | 99 ms | 140 ms | 166 ms |

With the whole photo in view, every tile is drawn, so the time is about the same as before or slightly longer. The largest temporary buffer for a 48 MP photo falls from 192 MB to 16 MB, one row of tiles.

`tests/browser/difference.spec.js` compares the pixels in view with a map drawn whole, after a gain change, after panning and after zooming out.
