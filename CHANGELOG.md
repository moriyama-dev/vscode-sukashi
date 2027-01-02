# Changelog

## 0.4.2 - 2027-01-01

- The status bar no longer shows **Sukashi :4780** while the local API is switched on. The API itself is unchanged; the log (**Sukashi: Show Log**) still says when it listens and on which port.

## 0.4.1 - 2027-01-01

- The print jobs have a button of their own, **Print Jobs**, left of **Open in Bambu Studio**. **Open in Bambu Studio** hands over the shown parts at once again, as in 0.3.0, and **Hand over without dividing** is gone from the list of jobs.
- The picture of a print job shows every piece in its true shape seen from above, with its holes, as Bambu Studio will show it. Before, it showed the hull around the piece, so that a frame looked like a filled plate. Lists that were made before get their pictures when they are opened.

## 0.4.0 - 2027-01-01

- **Print jobs that fit your printer.** Choose your 3D printer (the Bambu Lab printers are in the list; any other one is entered by its size), and **Open in Bambu Studio** divides the parts that are shown into jobs of one plate each. Parts are laid on a flat side, shapes that do not touch are placed one by one, and what is too large for the printer is listed with its size.
- The jobs are kept with their shapes, so that the next one can be opened hours later or after the editor was closed. Each job says whether it was handed over, and when.
- A job arrives in Bambu Studio as one 3MF file with everything in its place and every part as an object with its name: nothing has to be split, turned or arranged there any more. **Hand over without dividing** does what the button did in 0.3.0.
- New settings: `sukashi.print.printer`, `sukashi.print.size`, `sukashi.print.layFlat` and `sukashi.print.split`.

## 0.3.0 - 2026-12-31

- **Open in Bambu Studio** now hands over the parts that are shown, not the whole model: hide what you do not want to print, and the rest goes. Every part goes as an STL file of its own, named after the part, so that Bambu Studio gets separate objects that can be laid down one by one. Before, all parts arrived as one object in one 3MF file. **Save 3MF** is as it was.
- While a model is calculated, a card in the middle of the page says so, with a bar, the number of finished parts and about how long it will still take. The time comes from the last build of the same model, or else from the parts that are done.

## 0.2.0 - 2026-12-31

- **Open in Bambu Studio**: a button in the preview makes a 3MF file of the whole model and opens it in Bambu Studio. `sukashi.bambuStudioPath` says where Bambu Studio is when Sukashi does not find it.
- **Sukashi 3D Viewer**: a `.scad` file can be opened with Sukashi as its editor (**Open With…**), so that its tab is the model. Several files can be open at once. The README shows the setting that makes this happen on every click.
- **Move to New Window**: a button in the preview and in every viewer, and two commands, move the page into a window of its own and back.
- The Problems panel lists a problem once when two pages show the same model, and a mark put on one page appears on the other.
- When OpenSCAD cannot be started, the page says why even when it was opened later.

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
