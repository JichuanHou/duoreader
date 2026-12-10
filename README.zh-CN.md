# DuoReader

[English](./README.md) | 简体中文

本地优先的双语 EPUB 阅读器，基于 React、Vite 和 TypeScript 构建。书籍、阅读进度、译文、术语表和 API 凭证全部保存在本地浏览器中。

## 功能特性

- **简洁的 EPUB 书架**：通过顶部栏或整页拖拽导入 `.epub` 文件至 IndexedDB 本地书库，采用紧凑的 Apple Books 风格卡片（`Continue Reading` 与 `All Books`），完整保留原书排版结构、内嵌 `@font-face` 字体、作用域样式、多级目录以及可切换的脚注/尾注浮窗。
- **横向真分页与 4 种阅读模式**：`Interleaved`（对照）、`Original`（原文）与 `Translation`（译文）使用 CSS 多栏横向分页（宽屏自动双页跨栏），配合三槽位章节预渲染与跨页精准进度恢复；`Split` 提供左右分栏垂直阅读与句级悬停高亮对齐。
- **阅读外观（`Aa`）**：实时切换主题色板（`Paper`、`Night`、`Forest`）、阅读布局、字体（支持 `Original — book font` 原书内嵌字体），以及字号、行距、段距和页边距调节。
- **全书档案与两阶段文学翻译**：按书独立开启翻译（`translationEnabled` 默认关闭）。每本书仅分析一次，生成紧凑的 `BookDossier`（语体风格、规范术语、翻译规则），可选配更强的 `Dossier model`。翻译随阅读进度持续向前预译（`ensureLookahead`），采用 `[1]..[N]` 锚点流式直译、整批文学润色，以及零 token 的标点与全半角规范化。
- **悬浮术语抽屉（Book terms）**：随时查看和编辑全书术语（编辑即固定覆盖）、处理术语冲突或矛盾，并管理全局/单书术语表，展开抽屉不会挤压或重排阅读版面。

## 开发与运行

1. 安装 Node.js 20+。
2. 安装依赖并启动开发服务器：

```bash
npm install
npm run dev
```

在浏览器中打开 `http://localhost:5173`，并在 **Settings** 中配置 OpenAI 兼容的 Base URL、API Key 和模型名称。凭证仅保存在本地浏览器中，浏览器直连需要目标 API 端点支持 CORS。

### macOS 一键启动器

在 Finder 中打开项目目录：

- 推荐：双击 `DuoReader Launcher.app`
- 备用：双击 `start-duoreader.command`

两者都会在需要时自动安装依赖、启动 `http://localhost:5173` 本地服务，并在默认浏览器中打开 DuoReader。

### 生产构建

```bash
npm run build
npm run preview
```

## 测试与翻译评测

- **属性与回归测试套件**（离线运行，约 170 ms）：

```bash
npm test
```

- **五维翻译质量基准评测**（使用 `tests/eval-fixtures.json` 与 `tests/eval-baseline.json` 进行对比；若存在已忽略的 `.env.eval.local` 将自动加载）：

```bash
npm run eval:translation
```

- **浏览器 EPUB 样式测试**：启动 `npm run dev` 后打开 `http://localhost:5173/tests/epub-styles.html`。

## 开源协议

[MIT](./LICENSE)
