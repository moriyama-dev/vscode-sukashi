# Third-party notices

Sukashi itself is released under the MIT License (see `LICENSE`). The packaged extension also
contains the two works below, each under its own licence.

## OpenSCAD (`engine/openscad.cjs`)

The extension ships the official WebAssembly build of OpenSCAD and runs it as a separate program,
the way a command line would: it starts the file with arguments and reads the files it writes.
Nothing of OpenSCAD is linked into the extension's own code; `launcher/run.cjs` (MIT, part of
Sukashi) only starts it.

- Version: OpenSCAD 2026.11-RC1 (git `2127234b`), a release candidate.
- Taken from: <https://github.com/openscad/openscad/releases/tag/openscad-2026.11-RC1>, file
  `OpenSCAD-2026.11-RC1-WebAssembly-node.zip`. The file inside is used unchanged; it is only renamed
  from `openscad.js` to `openscad.cjs`. `scripts/fetch-engine.mjs` in the source repository downloads
  it and checks its SHA-256.
- Licence: GNU General Public License, version 2 or (at your option) any later version, with the
  OpenSCAD developers' permission to link it with CGAL. Copyright (C) 2009-2026 The OpenSCAD
  Developers. This copy is passed on under version 3 of that licence. The full texts are in
  `licenses/GPL-3.0.txt` and `licenses/GPL-2.0.txt`.

OpenSCAD comes with no warranty; see sections 15 and 16 of the licence.

### Source code of this build

The complete source is kept next to the extension's own releases, so that it stays available for
as long as this build is handed out:

<https://github.com/moriyama-dev/vscode-sukashi/releases/tag/openscad-2026.11-RC1-source>

That release holds:

- `openscad-2026.11-RC1.src.tar.gz`, the OpenSCAD developers' own source archive for this version
  (with their signature and checksum), including the Manifold and Clipper2 submodules;
- the sources of the libraries under the GPL and LGPL that are compiled in: CGAL 6.0.1, GMP 6.3.0,
  MPFR 4.2.1 and GLib 2.83.2 (the `wasm-vips` branch the build uses);
- the scripts that build the WebAssembly version (<https://github.com/openscad/openscad-wasm>);
- the unchanged binary archive, for comparison.

The same sources are at <https://github.com/openscad/openscad/tree/openscad-2026.11-RC1> and at the
projects named below.

### Libraries compiled into this build

Versions are those the build reports with `--info`. Each library remains under the licence of its
own project; the licence texts are in `licenses/OpenSCAD-libraries.txt`.

| Library                           | Version  | Licence                                   | Project                                                |
| --------------------------------- | -------- | ----------------------------------------- | ------------------------------------------------------ |
| Boost                             | 1.87     | BSL-1.0                                   | <https://www.boost.org>                                |
| CGAL                              | 6.0.1    | GPL-3.0-or-later and LGPL-3.0-or-later    | <https://github.com/CGAL/cgal>                         |
| GMP                               | 6.3.0    | LGPL-3.0-or-later                         | <https://gmplib.org>                                   |
| MPFR                              | 4.2.1    | LGPL-3.0-or-later                         | <https://www.mpfr.org>                                 |
| GLib                              | 2.83.2   | LGPL-2.1-or-later                         | <https://github.com/kleisauke/glib>                    |
| Clipper2                          | 2.0.1    | BSL-1.0                                   | <https://github.com/AngusJohnson/Clipper2>             |
| Eigen                             | 3.4.90   | MPL-2.0                                   | <https://gitlab.com/libeigen/eigen>                    |
| fontconfig                        | 2.16.2   | MIT-style (fontconfig licence)            | <https://gitlab.freedesktop.org/fontconfig/fontconfig> |
| FreeType                          | 2.13.3   | FreeType License                          | <https://github.com/freetype/freetype>                 |
| HarfBuzz                          | 11.2.1   | MIT-style ("Old MIT")                     | <https://github.com/harfbuzz/harfbuzz>                 |
| lib3mf                            | 2.3.2    | BSD-2-Clause                              | <https://github.com/3MFConsortium/lib3mf>              |
| libzip                            | 1.11.4   | BSD-3-Clause                              | <https://github.com/nih-at/libzip>                     |
| LodePNG                           | 20260102 | Zlib                                      | <https://github.com/lvandeve/lodepng>                  |
| Manifold                          | 3.5.4    | Apache-2.0                                | <https://github.com/elalish/manifold>                  |
| Expat, libffi, libxml2            |          | MIT                                       | see the licence texts                                  |
| zlib                              |          | Zlib                                      | <https://github.com/madler/zlib>                       |
| double-conversion                 |          | BSD-3-Clause                              | <https://github.com/google/double-conversion>          |
| liblzma (XZ Utils)                |          | public domain                             | <https://github.com/kobolabs/liblzma>                  |
| Emscripten runtime (musl, libc++) | 4.0.10   | MIT, NCSA, Apache-2.0 WITH LLVM-exception | <https://github.com/emscripten-core/emscripten>        |

GMP's and MPFR's versions are those of the build scripts; the build does not report them.
FreeType is used under the FreeType License: portions of this software are copyright (C) The
FreeType Project (<https://freetype.org>). All rights reserved.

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
