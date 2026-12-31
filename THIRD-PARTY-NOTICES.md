# Third-party notices

Sukashi itself is released under the MIT License (see `LICENSE`). The packaged extension also
contains the two works below, each under its own licence.

## OpenSCAD (`engine/openscad.cjs`)

The extension ships the official WebAssembly build of OpenSCAD and runs it as a separate program,
the way a command line would: it starts the file with arguments and reads the files it writes.
Nothing of OpenSCAD is linked into the extension's own code.

- Version: OpenSCAD 2026.11-RC1 (git `2127234b`)
- Taken from: <https://github.com/openscad/openscad/releases/tag/openscad-2026.11-RC1>, file
  `OpenSCAD-2026.11-RC1-WebAssembly-node.zip`. The file inside is used unchanged; it is only renamed
  from `openscad.js` to `openscad.cjs`. `scripts/fetch-engine.mjs` in the source repository downloads
  it and checks its SHA-256.
- Licence: GNU General Public License, version 2 or (at your option) any later version.
  Copyright (C) 2009-2026 The OpenSCAD Developers. This copy is passed on under version 3 of that
  licence. The full texts are in `licenses/GPL-3.0.txt` and `licenses/GPL-2.0.txt`.
- Source code: <https://github.com/openscad/openscad/tree/openscad-2026.11-RC1> (the same tag the
  binary was built from; its submodules and build scripts are part of that repository).

OpenSCAD comes with no warranty; see sections 15 and 16 of the licence.

That OpenSCAD build has these libraries compiled in, as it reports itself with `--info`. Each
remains under the licence of its own project:

| Library                           | Version  | Licence                                |
| --------------------------------- | -------- | -------------------------------------- |
| Boost                             | 1.87     | BSL-1.0                                |
| CGAL                              | 6.0.1    | GPL-3.0-or-later and LGPL-3.0-or-later |
| GMP and MPFR (used by CGAL)       |          | LGPL-3.0-or-later                      |
| Clipper2                          | 2.0.1    | BSL-1.0                                |
| Eigen                             | 3.4.90   | MPL-2.0                                |
| fontconfig                        | 2.16.2   | MIT-style (fontconfig licence)         |
| FreeType                          | 2.13.3   | FreeType License                       |
| GLib                              | 2.83.2   | LGPL-2.1-or-later                      |
| HarfBuzz                          | 11.2.1   | MIT-style ("Old MIT")                  |
| lib3mf                            | 2.3.2    | BSD-2-Clause                           |
| libzip                            | 1.11.4   | BSD-3-Clause                           |
| LodePNG                           | 20260102 | Zlib                                   |
| Manifold                          | 3.5.4    | Apache-2.0                             |
| Emscripten runtime (musl, libc++) | 4.0.10   | MIT and University of Illinois/NCSA    |

## three.js (inside `dist/viewer.js`)

Version 0.188.0, <https://github.com/mrdoob/three.js>.

```
The MIT License

Copyright © 2010-2026 three.js authors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```
