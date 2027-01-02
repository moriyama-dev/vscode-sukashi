# Sukashi: OpenSCAD Part Viewer

English | [日本語](README.ja.md)

Look inside an OpenSCAD assembly without editing the model. Sukashi is a live 3D preview for `.scad` files in which every part can be hidden, made translucent, shown alone or cut open. Every part has a short ID, and so has any face you point at, so you can tell an AI coding agent exactly which spot you mean.

![The preview with a translucent case, a marked face and the parts list](images/screenshot.png)

OpenSCAD is built in. There is nothing else to install.

Found a problem or have an idea? [Open an issue on GitHub](https://github.com/moriyama-dev/vscode-sukashi/issues).

## What it does

- **Live preview.** Save a `.scad` file and the preview updates in place. The camera, the hidden parts and the section stay as they were.
- **Per-part control.** Hide a part, make it translucent, show only that part, make everything else translucent, or cut the model open along X, Y or Z.
- **Part IDs.** Each part gets a short ID (`P1`, `P2`, …) that stays with the part's name while you edit. Click it to copy it.
- **Marks on faces.** Point at one face of a part and it gets its own ID (`P9-1`). Copying it gives a full description of the face: which part, which way it looks, where it is and how large it is.
- **Errors in the Problems panel.** OpenSCAD's errors and warnings appear on the line they are about. The last shape that worked stays on screen.
- **Export.** Save the whole model as 3MF for your slicer, or one part as STL.
- **Print with Bambu Studio.** Choose your printer, and the parts that are shown are divided into print jobs of one plate each. The jobs are kept, and open in Bambu Studio one after another.
- **A viewer for `.scad` files.** Open a `.scad` file with Sukashi as its editor and its tab is the 3D model, the way a picture opens as a picture.
- **A window of its own.** A button moves the preview or a viewer into its own window, for example on another screen, and back.
- **A local API for tools**, off by default: an AI coding agent or a script can read whether the last save built and what an ID stands for.

## Install

The extension works on Windows, macOS and Linux, in VS Code and in VSCodium. It needs a desktop editor: it does not run in a browser (vscode.dev).

### VS Code

1. Open the Extensions view: <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd> on Windows and Linux, <kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd> on macOS.
2. Search for **Sukashi** and click **Install**.

Or from a terminal:

```sh
code --install-extension moriyama-dev.vscode-sukashi
```

### VSCodium

Search for **Sukashi** in the Extensions view, or:

```sh
codium --install-extension moriyama-dev.vscode-sukashi
```

Both editors install new versions by themselves.

## Use it

1. Open a `.scad` file.
2. Click the preview icon at the top right of the editor, or run **Sukashi: Open Preview to the Side** from the Command Palette (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd>).
3. Edit and save. The preview follows.

The preview shows the `.scad` file that was saved last. To keep it on one file, right-click the file and choose **Sukashi: Show Only This File in the Preview**. **Sukashi: Follow Saved Files in the Preview** lets go of it again.

### Open a file as a model

The preview above follows your work. A **viewer** is the other way to look: it is the editor of one `.scad` file, and stays on that file.

- Right-click a `.scad` file, choose **Open With…**, then **Sukashi 3D Viewer**.
- To get the viewer every time you click a `.scad` file, add this to your settings (`settings.json`). **Open With…** → **Text Editor** still opens the code.

```json
"workbench.editorAssociations": {
  "*.scad": "sukashi.viewer"
}
```

Several files can be open in viewers at once, each in its own tab. A viewer is built again when its file, or a file it reads, is saved.

### A window of its own

The button with the arrow, at the top right of the preview and of every viewer, moves that page into a window of its own. Put it on another screen and keep the editor where it was. The same button brings it back. The commands are **Sukashi: Move to New Window** and **Sukashi: Move Back to Main Window**.

### Print with Bambu Studio

**Print Jobs** at the top of the page divides the parts that are on screen into **print jobs that fit your printer**. Hide the parts you do not want to print first.

1. **Choose your 3D printer.** Once is enough; **Settings** has the same choice. The Bambu Lab printers are in the list, and the size they can print follows from that. For any other printer, enter its width, depth and height.
2. **Open the jobs one after another.** A job is one plate. Press **Open in Bambu Studio** on the job that says **Next**, print it, then come back for the following one. A job that was handed over shows when.

Every part is turned so that it lies on a flat side and needs little support, and is placed at least 6 mm from the next one. Shapes of one part that do not touch, such as a left and a right leg, are placed one by one (lettering stays together). Both can be switched off. Bambu Studio gets a 3MF file with everything in its place, and each part is an object of its own with its name. It notes that the file is not from Bambu Lab; that is fine. Parts that are too large for the printer are listed with their size.

**The list stays.** It is saved together with the shapes, so you can go on hours later, or after the editor was closed. A list that is under way does not change when the model does; when the screen shows something else, the page says so and offers **Make the list again from what is shown**. When you change the printer, only the jobs that were not handed over yet are divided again.

Good to know:

- The side a part lies on is worked out from its flat sides, overhangs and height. Turn it in Bambu Studio when strength or looks call for another side.
- Bambu Studio keeps its own choice of printer. Set it to the same one.
- The prime tower of a print in several colours is not taken into account.
- The colours of the parts are not carried over.
- **Open in Bambu Studio** at the top of the page, next to **Print Jobs**, divides nothing: it opens all parts that are shown at once, as they stand in the model. When Bambu Studio asks _Load these files as a single object with multiple parts?_, answer **No** to get separate objects.

The files are kept with the extension's own data, not among your models. For the whole model in one file, use **Save 3MF**.

Sukashi looks for Bambu Studio where it is normally installed: on the `PATH` or as a Flatpak on Linux, in `Applications` on macOS, under `Program Files` on Windows. If yours is somewhere else, put its path in the setting `sukashi.bambuStudioPath`. This was tried with the Flatpak of Bambu Studio 2.9.2 on Linux; on macOS and Windows it has not been tried on a real computer yet.

Bambu Studio is a product of Bambu Lab. Sukashi is not affiliated with Bambu Lab.

### Name the parts

A model without names is shown as one piece. To get parts, wrap each one in `part()`:

```scad
module part(name, col) {
  echo(str("@part|", name, "|", is_undef(col) ? "" : col));
  if (is_undef($only) || $only == name) {
    if (is_undef(col)) children(); else color(col) children();
  }
}

part("case", "SteelBlue") difference() { cube([70, 50, 28]); translate([2, 2, 2]) cube([66, 46, 28]); }
part("lid", "Orange") translate([0, 0, 28]) cube([70, 50, 2]);
```

**Sukashi: Insert the part() Module** puts the module at the top of the open file. The module is plain OpenSCAD: the model still opens in OpenSCAD itself and still exports as before.

Names can be made in a loop (`part(str("standoff", i))`). Shapes outside every `part()` are drawn on top of every part, and the preview says so.

### Controls

Every key also has a button in the preview's top row.

| Key                                     | What it does                                                                   |
| --------------------------------------- | ------------------------------------------------------------------------------ |
| Click                                   | Select a part (<kbd>Shift</kbd> adds)                                          |
| <kbd>H</kbd>                            | Hide the selected parts                                                        |
| <kbd>T</kbd>                            | Make the selected parts translucent, or solid again                            |
| <kbd>I</kbd>                            | Show only the selected parts, or all of them again                             |
| <kbd>X</kbd>                            | Make the whole model translucent, or solid again                               |
| <kbd>C</kbd>                            | Section: X → Y → Z → off. <kbd>←</kbd> <kbd>→</kbd> move it                    |
| <kbd>M</kbd>                            | Mark faces: switch it on, then click a face                                    |
| <kbd>Z</kbd>                            | Undo one step of the view                                                      |
| <kbd>Esc</kbd>                          | Show everything as it was                                                      |
| <kbd>F</kbd>, <kbd>0</kbd>–<kbd>6</kbd> | Fit the model; look diagonally, from the front, right, top, back, left, bottom |
| <kbd>?</kbd>                            | List of controls                                                               |

Mouse: drag with the left button to turn the view around the point you grabbed, with the right button to move it, and use the wheel to zoom. A double click on a part pins the centre of rotation there; a double click on empty space releases it.

### Point at a face

Sometimes a part's name is not enough: you mean _this_ notch, not the whole part.

1. Press <kbd>M</kbd> (or the **Mark a face** button) and click the face. <kbd>Alt</kbd>+click does the same without switching anything on.
2. The face is coloured and gets an ID such as `P9-1`: mark 1 on part `P9`.
3. Click the ID in the parts list to copy a description like this one:

```text
P9-1: flat face of "sled" (P9). Normal [0.71, 0, 0.71]. Centre [12, 5, 7.25] mm. Extent x 10..14, y 0..10, z 5..9.5 mm. Area 18.76 mm². Marked at [12.35, 0, 7.5].
```

Paste that into a chat and whoever edits the model knows which face you mean. You only mark what you want to talk about; nothing is marked by itself.

A mark stays on its face while you edit the model. When the face moves away or disappears, the mark is shown as **lost** and is not quietly moved to another face. Remove a mark with the × beside it.

### Work with an AI coding agent

- **Errors.** They are in the Problems panel, which agents that run inside the editor read.
- **IDs.** Say `P4`, or paste the description of a mark.
- **Local API.** Turn on the setting `sukashi.localApi.enabled` and tools on the same computer can ask:

```sh
# Did the last save build? JSON with "status" ("ok", "error", "building"), the error text, the parts and the marks.
curl -s http://127.0.0.1:4780/api/state

# The file on screen, then one "ID<TAB>name" line per part and one "ID<TAB>name<TAB>description" line per mark.
curl -s http://127.0.0.1:4780/api/parts

# Show a file and keep the preview on it. Answers once the model has been built.
curl -s -X POST -H 'X-Sukashi: 1' -d '{"path": "/full/path/model.scad"}' http://127.0.0.1:4780/api/open
```

The API speaks for the preview. A file that is open in a viewer of its own is not what it reports; `POST /api/open` shows a file in the preview.

The API listens on `127.0.0.1` only, so nothing outside the computer can reach it, and it refuses requests that come from web pages. Anything else running under your user account on the same computer can read it, which is why it is off until you turn it on. With several editor windows open, the first window answers.

## Settings

| Setting                    | Default         | What it does                                                |
| -------------------------- | --------------- | ----------------------------------------------------------- |
| `sukashi.followSavedFiles` | on              | Switch the preview to whichever `.scad` file was saved last |
| `sukashi.openscadPath`     | empty           | An OpenSCAD program to use instead of the built-in one      |
| `sukashi.bambuStudioPath`  | empty           | Where Bambu Studio is, when Sukashi does not find it itself |
| `sukashi.print.printer`    | empty           | Your 3D printer                                             |
| `sukashi.print.size`       | 220 × 220 × 250 | The size of a printer that is not in the list, in mm        |
| `sukashi.print.layFlat`    | on              | Lay the parts of a print job flat                           |
| `sukashi.print.split`      | on              | Place separate shapes one by one in a print job             |
| `sukashi.localApi.enabled` | off             | Answer tools on this computer over HTTP                     |
| `sukashi.localApi.port`    | `4780`          | The port of the local API                                   |

## Good to know

- **Which OpenSCAD.** The built-in one is the official WebAssembly build of OpenSCAD 2026.11-RC1 with the Manifold backend. It runs on your computer; your models are not sent anywhere.
- **Text.** `text()` uses the fonts installed on the computer. With the built-in OpenSCAD, a model that uses `text()` takes a few seconds longer to build. A native OpenSCAD set in `sukashi.openscadPath` does not have that delay.
- **Where IDs and marks are kept.** Outside your project, in one folder per user, so that VS Code and VSCodium show the same IDs: `~/.local/state/sukashi` on Linux, `~/Library/Application Support/sukashi` on macOS, `%LOCALAPPDATA%\sukashi` on Windows. Set the environment variable `SUKASHI_STATE_DIR` to use another folder.
- **Remote folders.** With Remote-SSH, WSL or a dev container, the extension runs where the files are.
- **Cost when idle.** Nothing runs until you open the preview or a viewer (or turn on the local API), and it stops when you close them.

## Licence

Sukashi is released under the [MIT License](LICENSE). The packaged extension contains OpenSCAD, which is free software under the GNU General Public License, and three.js (MIT). See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) for the licences and for where to get OpenSCAD's source code.

Sukashi (透かし) is Japanese for "seeing through".
