# Gears of War Mod Maker

A browser INI editor and COGBox mod maker for Gears of War (Unreal Engine 3),
built on a dependency-free JavaScript port of coalesced-inifier. It runs on any
static host (including GitHub Pages) and has no build step.

## Mod maker UI

Open `index.html` from any static host (GitHub Pages works as-is). It also
runs from `file://` in browsers that allow localStorage for local files. There
is no build step and no server-side component.

To publish it on GitHub Pages, push the repository and set **Settings >
Pages > Deploy from a branch** to the branch root. No workflow or build step
is needed.

What it does:

- Unpacks a `Coalesced_*.bin` into its individual `.ini` / `.int` files.
- Opens loose `.ini` / `.int` files, folders, and existing COGBox mod zips.
- Keeps any number of files in one project, with tabs, a file filter, a
  section outline, and a parse-error list that links to the failing line.
- Opens files in a CodeMirror 5 editor with INI syntax highlighting, line
  numbers, bracket matching, undo/redo, in-file find (Ctrl/Cmd+F), and
  comment toggling (Ctrl/Cmd+/).
- Searches properties across every file by key, value or section, with a
  keys/values scope, match-case option, and results that jump to the exact
  line. Use the **Search** inspector tab, the toolbar search button, or
  Ctrl+Shift+F.
- Tracks each file's imported original text and semantically diffs your edits.
- Exports **changes only** by default: a COGBox config fragment containing
  just the modified keys, not the whole container. The downloaded zip is:

  ```text
  MyMod/
    mod.ini
    config/changes.ini
  ```

  COGBox merges that fragment over the game's own Coalesced settings at
  startup.

- The **Full Coalesced container** mode is still available as an advanced
  fallback. It writes the packed container under `GearGame/CookedXbox360/` and
  includes every file, changed or not. The zip also carries
  `GearGame/Xbox360TOC.txt` with the packed container's entry (size + MD5)
  rewritten, because the games' start-up check compares both. Import your
  game's own `Xbox360TOC.txt` first (**Import → Set original TOC**) and the
  export updates that complete table; without it the zip holds the single
  Coalesced line to merge by hand.

The **Mod settings** dialog fills in `mod.ini` (Name, Version, Author,
Description, Game, Side, Requires, Api) and chooses the container file name,
path prefix, and export mode. The prefix is taken from the imported container
(`..\` for most Gears UE3 builds).

### Changes-only export and baselines

Every file keeps the text it had when it was imported. That original is the
baseline used to produce the fragment:

- Importing a `.bin` (or a COGBox zip with a bin) records every unpacked file
  as original.
- Files created with **New file** have an empty baseline, so their whole
  contents are added.
- Importing loose `.ini`/`.int` files treats the imported text as the
  baseline. Use **New file** for files the game does not already have.
- If a project was saved before baseline tracking, its files have no baseline.
  **Import → Set original baseline (.bin)** loads the original container
  without overwriting your edits, so changes-only export can work.
- Renaming a file does not change the original path used to target the game's
  file.
- Deleting a file only removes it from this project; config fragments cannot
  delete a file from the game. Removed sections have their keys removed, but
  the section header itself cannot be deleted.

The exporter compares sections and keys case-insensitively (matching UE3 and
COGBox) and ignores comments, whitespace, and ordering. It emits:

```ini
##### GearGame\Config\GearAI.ini
[GearAI]
Aggressiveness=0.5
+NewKey=value
-RemovedKey=oldValue
```

Values that COGBox's line-based fragment parser cannot represent exactly
(newlines, trailing whitespace, keys containing `=`) are reported and block
changes-only export. Use the full container for those cases.

COGBox appends a replaced key at the end of its section. Values inside the key
keep their order, but if the relative order of different keys matters, use the
full container.

Editor shortcuts: `Ctrl/Cmd+F` finds in the current file, `Ctrl/Cmd+/`
toggles `;` comments, `Ctrl/Cmd+S` saves locally, `Ctrl/Cmd+E` opens mod
settings, and `Ctrl/Cmd+Shift+F` searches properties across every file.

### Full container export and the Xbox 360 table of contents

The games verify cooked files at start-up against `Xbox360TOC.txt`, a table in
the game's top folder (for example `GearGame\Xbox360TOC.txt`) whose lines hold
a size, an uncompressed size, an optional sector (Gears 1 and 2), the file
path, and an MD5. A replaced `Coalesced_*.bin` needs its line updated with the
new size and hash, or the game reports a corrupt disc.

Full container exports handle this automatically:

- The packed container is hashed with MD5 (`lib/md5.js`), and the zip gains
  `MyMod/GearGame/Xbox360TOC.txt`.
- With **Import → Set original TOC** you load your game's real table; the
  export then rewrites only the Coalesced entry (size and MD5, everything
  else byte-for-byte) and ships the complete, ready-to-install file. COGBox
  mod zips that contain a table pick it up on import.
- Without an imported table the export cannot know the other entries, so the
  file holds just the Coalesced line, e.g.:

  ```text
  1305998 0 ..\GearGame\CookedXbox360\Coalesced_INT.bin 3cab0a4f2237b00875ab02061bdd46a6
  ```

  Gears 1 and 2 get a sector field between the sizes (`1305998 0 0 …`).
  Merge that line into your game's `Xbox360TOC.txt` by hand, or import the
  table and re-export. COGBox ignores tables shipped inside mods and builds
  its own, so the extra file is harmless there.

### Project storage

Everything is local. The project is serialised to JSON, gzipped with
`CompressionStream`, base64-encoded, and stored under one `localStorage` key
(`gears-of-war-mod-maker.v1`). Projects saved under the old
`coalesced-mod-maker.v1` key are migrated automatically on load. Saves happen
automatically after a short debounce;
changing files only rewrites that one key, and the storage meter in the
sidebar shows the compressed size against a conservative 5 MB budget. The
snapshot stores both the current and original text so the diff survives a
reload; gzip makes the similar copies cheap. Nothing is uploaded.

If `localStorage` is full, the app keeps working in memory and warns you so
you can export or delete files before closing the tab.

### Files

```text
index.html              UI shell (Bootstrap 5 CDN, CodeMirror 5 vendored)
assets/app.css          Layout, theme, editor and inspector styling
assets/favicon.svg      Original crimson gear app mark
assets/favicon.ico      Favicon fallback (16/32/48)
assets/favicon-32.png   PNG favicon fallback
assets/apple-touch-icon.png
assets/app.js           Editor, project state, import/export wiring
assets/diff.js          Semantic INI diff for COGBox config fragments
assets/ini-mode.js      CodeMirror INI mode (properties wrapper)
assets/zip.js           Small ZIP reader/writer (deflate-raw or stored)
assets/store.js         Gzipped localStorage persistence
lib/gowenc.js           Coalesced primitive codec
lib/ini.js              INI parser/writer
lib/gow2.js             Coalesced container pack/unpack
lib/md5.js              MD5 (RFC 1321) for TOC hashing
lib/toc.js              Xbox360TOC.txt entry rewrite/emit
vendor/codemirror/      CodeMirror 5.65.18 and addons (MIT)
test/ui-selftest.mjs    ZIP, storage and container round-trip tests
test/diff-selftest.mjs  Changes-only diff and fragment merge tests
```

The UI is source-first: the text you see is the file that will be packed. The
outline and problems panel are read-only helpers. The problems panel also
warns when keys appear before the first `[Section]`, because UE3 drops those
when packing. Comments are not preserved by the UE3 container format itself
(the codec discards them, as the Go tool did), but imported loose files keep
their text in the project until you export.

CodeMirror is vendored under `vendor/codemirror/` so the editor does not
depend on a runtime CDN. Bootstrap and Bootstrap Icons still come from
jsDelivr.

## What is ported

| Go source | JavaScript |
| --- | --- |
| `gowenc/gowenc.go` | `lib/gowenc.js` |
| `gow2/read/gow2read.go` | `lib/gow2.js` (`readCoalescedIniFiles`) |
| `gow2/write/write.go` | `lib/gow2.js` (`pack`) |
| `gow2/gow2.go` (`Pack`, `Unpack`, `detectPrefix`) | `lib/gow2.js` |
| `gopkg.in/ini` usage | `lib/ini.js` |

Everything stays in memory: `unpack()` returns INI text files, `pack()` takes
them back, and nothing touches the filesystem or the network.

The CLI, HTTP server, templates, ZIP handling and filesystem walking from the
Go application are not part of the codec and are not included. The MD5 TOC
reporting it printed after packing is now covered in the browser instead:
`lib/md5.js` and `lib/toc.js` hash a packed container and rewrite the
`Xbox360TOC.txt` entry (see the API section below).

## Loading

The files are classic scripts that publish everything under a `Coalesced`
global. Load them in this order:

```html
<script src="lib/gowenc.js"></script>
<script src="lib/ini.js"></script>
<script src="lib/gow2.js"></script>
<script src="lib/md5.js"></script>
<script src="lib/toc.js"></script>
```

They work from `file://`, from a static host, or from any JavaScript runtime
with `TextDecoder`/`TextEncoder` (including Node).

## API

### High level: container <-> INI files

```js
const { prefix, files } = Coalesced.gow2.unpack(coalescedBytes);
// prefix: '..\\' for Gears of War 2, '..\\..\\' for Lollipop Chainsaw, ...
// files:  [{ path: 'GearGame/Config/GearAI.ini', ini: '[GearAI]\n...' }, ...]

const packedBytes = Coalesced.gow2.pack(files, prefix);
// packedBytes is a Uint8Array ready to save as Coalesced_int.bin
```

`unpack(input)` accepts a `Uint8Array` (or anything a `Uint8Array` can be
constructed from). Paths are relative, use forward slashes and have the
detected prefix removed. Entries are ordered exactly like the original
recursive directory walk, so the output is byte-compatible with the Go tool.

`pack(entries, prefix)` accepts `[{ path, ini }]`. Only `.ini` and `.int`
files are packed; other entries are ignored. Paths must be relative (a `..`
segment or an absolute Windows path is rejected).

### Low level: binary container

```js
const container = Coalesced.gow2.readCoalescedIniFiles(bytes);
// { files: [{ name: '..\\GearGame\\Config\\GearAI.ini',
//             sections: [{ name: 'GearAI',
//                          values: [{ key: 'SomeKey', value: 'SomeValue' }] }] }] }

const bytesAgain = Coalesced.gow2.writeCoalescedIniFiles(container.files);
const detectedPrefix = Coalesced.gow2.detectPrefix(container.files);
```

Comment keys (`;...` and `#...`) are stored under the same `IGNORED_SC_` /
`IGNORED_SH_` names the Go tool uses, so they survive an INI round trip.
`writeCoalescedIniFiles` reverses that rename.

### INI parser and writer

```js
const file = Coalesced.ini.parse(iniText);
const text = Coalesced.ini.serialize(file);
```

The data model is `{ sections: [{ name, keys: [{ name, values }] }] }`, where
`values` holds the non-empty values of a key in order. Repeated keys become
multiple values, and a key with no values is written as `key =`. Comments are
not preserved (the Go tool discards them as well).

### Primitives

```js
const reader = new Coalesced.gowenc.ByteReader(bytes);
const name = Coalesced.gowenc.readUtf16InvLen(reader);
const count = Coalesced.gowenc.readUint32BE(reader);

const writer = new Coalesced.gowenc.ByteWriter();
Coalesced.gowenc.writeUint32BE(writer, 3);
Coalesced.gowenc.writeUtf16InvLen(writer, '..\\GearGame\\Config\\GearAI.ini');
const out = writer.toUint8Array();
```

### MD5 and the Xbox 360 table of contents

```js
const hash = Coalesced.md5(packedBytes);
// '3cab0a4f2237b00875ab02061bdd46a6' - lowercase hex, as the TOC holds it

const { text, changed } = Coalesced.toc.updateEntry(tocText, 'Coalesced_INT.bin',
    packedBytes.length, hash);
// rewrites the size and MD5 of every entry whose path ends with
// '\Coalesced_INT.bin'; other fields, lines and endings are kept

const line = Coalesced.toc.entryLine('..\\GearGame\\CookedXbox360\\Coalesced_INT.bin',
    packedBytes.length, hash, false);
// '1305998 0 ..\\GearGame\\... 3cab0a...' - pass true for the sector field
// that Gears 1 and 2 carry between the sizes and the path
```

## Compatibility

The test suite compares against output produced by the Go implementation:

- The INI files produced by `unpack()` are byte-for-byte identical to the Go
  tool's unpacked files for the fixture.
- Packing the fixture's source INI folder reproduces the Go tool's
  `Coalesced_int.bin` byte for byte.
- Packing the unpacked files reproduces the Go tool's round-trip binary byte
  for byte.
- `readCoalescedIniFiles` / `writeCoalescedIniFiles` are symmetric.

A few edge cases are handled more safely than the original:

- `"""` multiline values are accepted when the opening delimiter is alone on
  the key line as well as when the first line of text follows it on the same
  line.
- Values ending in a backslash are quoted. The Go writer emits them raw, which
  makes the next pack treat the next line as a continuation and corrupt the
  file.
- Values that begin with a double quote, or that are entirely surrounded by
  single or double quotes, are quoted so the parser does not strip them.
- Non-BMP characters (emoji, etc.) are written as proper UTF-16 surrogate
  pairs. The Go writer writes only the low 16 bits of each rune.
- Empty strings are written as a `uint32` zero (the form the original packer
  uses for empty values). A `0xFFFFFFFF` length is also treated as empty on
  read, matching the Go reader.
- The four-backslash backtick workaround from the Go reader is not reproduced
  because it puts the backticks into the value when packing again.
- CRLF input is normalized to LF while parsing INI text.

As in the Go tool, duplicate identical values of the same key are deduplicated
when unpacking, so unpack -> pack is not guaranteed to be byte-identical when
the source contains exact duplicate values.

## Tests

```shell
node test/selftest.mjs
node test/ui-selftest.mjs
node test/diff-selftest.mjs
```

`test/ui-selftest.mjs` also checks the browser ZIP writer/reader against a zip
made by Python and exercises the compressed project store. `test/diff-selftest.mjs`
checks the changes-only exporter against a small mirror of COGBox's fragment
merge rules. The two UTF-16 fixture checks in `test/selftest.mjs` read files
from the upstream Go repo's `testdata/` directory; they are skipped if those
fixtures are not present.

The fixtures under `test/fixtures` were generated with the Go implementation.
The tests use only Node built-ins; the library itself has no dependencies.
