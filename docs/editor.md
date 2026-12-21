# ofd-editor — Standalone Word-like OFD Editor Module

A standalone, zero-runtime-dependency, lossless browser OFD editor built on top of `ofd.js` (Route 1 architecture: **SVG interactive layer + `contenteditable` inline paragraph editing + incremental lossless OFD XML patching + native ZIP passthrough packaging**).

## Key Features

- **Zero runtime dependencies & compact size**: Standalone bundle `build/editor/ofd-editor.min.js` (~45 KB), using native `CompressionStream` and `DOMParser` without bloating `ofd.min.js`.
- **Byte-level lossless passthrough**: Untouched pages, embedded fonts, and images are copied verbatim from the original OFD ZIP; only modified/new XML and media resources are recompressed.
- **Signature protection & one-click stripping**: Detects digital signatures on load and locks signed documents as read-only by default. Calling `stripSignatures()` removes `<Signatures>` from `OFD.xml` and deletes `Signatures.xml` / `Signs/*` entries so the document can be edited and exported as an unsigned copy.
- **Word-like inline text editing**:
  - Double-clicking text automatically groups adjacent same-style `TextObject` items into a logical paragraph (toggleable with single-box mode).
  - Overlays a native `contenteditable` box for full IME, selection, line wrapping, and live toolbar styling.
  - On commit, recalculates per-character `DeltaX`, strips stale `CGTransform`, and automatically falls back to a standard font in `PublicRes.xml` if newly typed characters are missing from the embedded subset font's `cmap`.
- **Rich object & page operations**: Insert text boxes, PNG/JPEG images, highlighter overlays, black redaction blocks, and bordered rectangles; drag to move, resize via corner handle, nudge with arrow keys (0.5 mm), delete; add blank pages, delete pages, reorder pages; multi-step Undo / Redo (`Ctrl+Z` / `Ctrl+Y`).

## Build

```bash
npm run build:editor
# Outputs: build/editor/ofd-editor.js and build/editor/ofd-editor.min.js
```

## Quick Start (Browser)

```html
<div id="editorMount"></div>
<script src="build/ofd/ofd.min.js"></script>
<script src="build/editor/ofd-editor.min.js"></script>
<script>
  const editor = OFDEditor.create(document.getElementById('editorMount'), {
    width: 794,
    paragraphMode: true,
    onStateChange(state) {
      if (state.lockedBySignature) {
        console.log('Signatures detected:', state.signatureCount);
      }
    },
  });

  await editor.load('sample.ofd');
  if (editor.lockedBySignature) {
    await editor.stripSignatures();
  }

  const bytes = await editor.exportOfd();
</script>
```

## Public API

### `OFDEditor.create(container, options?)`

Creates an `OfdEditor` instance mounted to `container`:

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `width` | `number` | `794` | Page display width in pixels at 100% zoom |
| `paragraphMode` | `boolean` | `true` | Automatically aggregate adjacent same-style lines into a logical paragraph on double-click |
| `onStateChange` | `(state) => void` | `null` | Callback fired on load, page change, signature lock/strip, or undo/redo state updates |
| `onSelectionChange` | `(sel) => void` | `null` | Callback fired when object selection or inline text editing state changes |
| `onNotice` | `(msg, level) => void` | `null` | Notification callback (`info` / `ok` / `warn` / `err`) |

### `OfdEditor` Methods

| Method | Description |
| --- | --- |
| `load(source)` | Load an OFD document (URL / File / Blob / ArrayBuffer / Uint8Array) |
| `stripSignatures()` | Strip all digital signatures and signature files, unlocking editing as an unsigned copy |
| `insertText(opts?)` | Insert a new text box on the current page and enter inline editing immediately |
| `insertImage(fileOrBytes, ext?)` | Insert a PNG/JPEG image and register it in `DocumentRes.xml` |
| `insertRect(preset?, opts?)` | Insert a rectangle: `'rect'` (outline), `'highlight'` (translucent yellow), or `'redact'` (solid black) |
| `setTextStyle(patch)` | Live-update `{ fontName, size, color, bold, italic, align }` while editing text |
| `deleteSelected()` | Delete the currently selected object |
| `addBlankPage()` / `deleteCurrentPage()` / `moveCurrentPage(delta)` | Add blank page, delete current page, or reorder pages |
| `goToPage(index)` / `setZoom(zoom)` / `setParagraphMode(enabled)` | Navigate pages, adjust zoom, or toggle paragraph aggregation |
| `undo()` / `redo()` | Undo / Redo (up to 50 steps) |
| `exportOfd()` | Export the incrementally repackaged standard `.ofd` as `Uint8Array` |

### `OFDEditor.openSession(ofd)` (Headless Data Layer)

For Node.js or custom UIs, opens a lossless `OfdDocumentSession` directly from an `OFD.load()` document with `hasSignatures()`, `stripSignatures()`, `replaceTextObjects()`, `insertTextObject()`, `insertRectObject()`, `insertImageObject()`, `updateObjectBoundary()`, `deleteObject()`, `addBlankPage()`, `deletePage()`, `movePage()`, and `exportBytes()`.

## Known Limitations

- Text that was converted to vector outlines (`PathObject`) when the original OFD was created cannot be edited as text; it can only be deleted or covered and replaced with a new text box.
- Browser `Canvas measureText()` may differ by 1%–2% from server-side font engines depending on installed system fonts; explicit per-character `DeltaX` and bounding box padding minimize cross-reader drift.
- Stripping signatures produces a new **unsigned OFD copy** and intentionally removes the original legal signature validity.
