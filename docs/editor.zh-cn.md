# ofd-editor — 独立 OFD 类 Word 在线编辑模块

基于 `ofd.js` 的纯浏览器端零运行时依赖 OFD 无损编辑模块（路线 1：**SVG 交互层 + `contenteditable` 段落编辑 + OFD XML 增量无损回写 + 原生 ZIP 透传打包**）。

## 核心特性

- **零运行时依赖，体积轻量**：独立构建产物 `build/editor/ofd-editor.min.js`（~45 KB），浏览器端使用原生 `CompressionStream` 与 `DOMParser` 增量打包，不膨胀核心引擎 `ofd.min.js`。
- **原文件字节级无损**：仅重压缩修改/新增的 XML 与图片资源，未改动的页面、字体与图片从原始 OFD ZIP 零拷贝透传。
- **签章保护与一键剥离**：自动检测文档中的数字签章，含签章文档默认锁定只读；用户确认后可调用 `stripSignatures()` 彻底剥离 `OFD.xml` 的签章引用与 `Signs/` 目录文件，另存为合规的未签章副本。
- **类 Word 文本原地编辑**：
  - 双击文字自动将同行/连续同样式的 `TextObject` 聚合成逻辑段落（支持切换单框模式）；
  - 使用原生 `contenteditable` 覆盖层获得完整中文输入法、选区、折行与样式调整体验；
  - 提交时自动测量字符宽度并重算 `DeltaX`、剥离旧 `CGTransform`；若原内嵌子集字体缺少新输入的字符，自动在 `PublicRes.xml` 注册标准回退字体避免乱码。
- **丰富的图文与页面操作**：插入文本框、PNG/JPEG 图片、荧光高亮块、脱敏涂黑块、线框矩形；选中对象拖拽移动、右下角手柄缩放、方向键 0.5mm 微调、删除；页面新增空白页、删除页、前后调序；内置多步撤销/重做（`Ctrl+Z` / `Ctrl+Y`）。

## 构建

```bash
npm run build:editor
# 产出：build/editor/ofd-editor.js 与 build/editor/ofd-editor.min.js
```

## 快速开始（浏览器）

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
        console.log('含签章数量:', state.signatureCount);
      }
    },
  });

  await editor.load('sample.ofd');
  // 若含签章且用户确认剥离：
  if (editor.lockedBySignature) {
    await editor.stripSignatures();
  }

  // 导出新的标准 OFD 字节流
  const bytes = await editor.exportOfd();
</script>
```

## 公开 API

### `OFDEditor.create(container, options?)`

创建挂载到指定 DOM 容器的编辑器实例 `OfdEditor`：

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `width` | `number` | `794` | 100% 缩放时的页面显示宽度（px） |
| `paragraphMode` | `boolean` | `true` | 双击文字时是否自动聚合相邻同样式行为逻辑段落 |
| `onStateChange` | `(state) => void` | `null` | 文档加载、翻页、签章锁定、撤销/重做状态变更回调 |
| `onSelectionChange` | `(sel) => void` | `null` | 选中对象或进入/退出文本编辑态回调 |
| `onNotice` | `(msg, level) => void` | `null` | 操作提示回调（`info` / `ok` / `warn` / `err`） |

### `OfdEditor` 实例方法

| 方法 | 说明 |
| --- | --- |
| `load(source)` | 加载 OFD（支持 URL / File / Blob / ArrayBuffer / Uint8Array） |
| `stripSignatures()` | 剥离全部数字签章与签章文件，解锁编辑并标记为未签章副本 |
| `insertText(opts?)` | 在当前页插入文本框并立即进入原地编辑 |
| `insertImage(fileOrBytes, ext?)` | 在当前页插入 PNG / JPEG 图片并自动注册到 `DocumentRes.xml` |
| `insertRect(preset?, opts?)` | 插入矩形：`'rect'`（线框）/ `'highlight'`（荧光高亮）/ `'redact'`（脱敏涂黑） |
| `setTextStyle(patch)` | 在文本编辑态实时修改 `{ fontName, size, color, bold, italic, align }` |
| `deleteSelected()` | 删除当前选中图元 |
| `addBlankPage()` / `deleteCurrentPage()` / `moveCurrentPage(delta)` | 新增空白页、删除当前页、调整页序 |
| `goToPage(index)` / `setZoom(zoom)` / `setParagraphMode(enabled)` | 翻页、缩放、切换段落聚合模式 |
| `undo()` / `redo()` | 撤销 / 重做（默认保留最近 50 步） |
| `exportOfd()` | 导出增量重打包后的标准 `.ofd` `Uint8Array` |

### `OFDEditor.openSession(ofd)`（无头数据层）

适用于 Node.js 或自定义 UI，直接操作已通过 `OFD.load()` 加载的文档会话：提供 `hasSignatures()`、`stripSignatures()`、`replaceTextObjects()`、`insertTextObject()`、`insertRectObject()`、`insertImageObject()`、`updateObjectBoundary()`、`deleteObject()`、`addBlankPage()`、`deletePage()`、`movePage()`、`exportBytes()`。

## 已知限制

- 若原 OFD 中的文字在生成时已被转曲为矢量路径（`PathObject`），无法作为文本双击编辑，只能作为图形删除或遮盖后重新插入文字。
- `Canvas measureText()` 与后端排版引擎在不同系统字体下可能存在 1%~2% 的字宽微差，模块已通过显式输出逐字 `DeltaX` 与留白缓冲尽量收敛。
- 剥离签章并导出的是新的**未签章 OFD 副本**，不会保留原文件的法律签章效力。
