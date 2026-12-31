# Changelog

## 0.1.0 - 2026-12-31

First version as an editor extension. Sukashi was a small local web app before; this is the same viewer inside VS Code and VSCodium.

- A live 3D preview for `.scad` files beside the editor. It follows the file that was saved last, or stays on one file.
- Per-part control: hide, translucent, show alone, everything translucent, section along X, Y or Z, undo.
- A short ID for every part (`P1`, `P2`, …) that stays with the part's name.
- New: **marks on faces**. Press <kbd>M</kbd> and click a face, or <kbd>Alt</kbd>+click it, and the face gets its own ID (`P9-1`). Copying the ID gives a description of the face to paste into a chat. A mark whose face moved away is shown as lost.
- OpenSCAD's errors and warnings in the Problems panel, on the line they are about.
- Save the whole model as 3MF and one part as STL.
- A local API for tools on the same computer (`sukashi.localApi.enabled`, off by default).
- OpenSCAD 2026.11-RC1 is built in, on Windows, macOS and Linux, and `text()` uses the fonts of the computer; `sukashi.openscadPath` uses another OpenSCAD.
- English and Japanese.
