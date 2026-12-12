# Third-party notices

## marked

`renderer/vendor/marked.min.js` bundles marked v12.0.2.

- Copyright (c) 2011-2024, Christopher Jeffrey
- License: MIT
- https://github.com/markedjs/marked

marked is the only runtime dependency this project ships. It is inlined into the
served page, so a canvas works with no network access.

## Archify (optional, not bundled)

Diagrams shown on nodes can be produced by [Archify](https://github.com/tt-a1i/archify).
Archify is not vendored here: `canvas_attach_diagram` only points a node at SVG
and HTML files that already exist in the canvas' `diagrams/` directory.
