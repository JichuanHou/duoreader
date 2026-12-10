# DuoReader

[English](./README.md) | 简体中文

一款本地优先的双语 EPUB 阅读器。你的书籍、阅读进度、译文、术语表和 API 密钥全部保存在本地浏览器中。

## 核心体验

- **拖入即读 EPUB**：把 `.epub` 文件直接拖进书架即可阅读，保留原书排版、内嵌字体、多级目录和点击展开的脚注。
- **4 种阅读布局**：支持横向翻页（**Interleaved** 对照、**Original** 原文、**Translation** 译文，宽屏自动双页跨栏）和垂直左右分栏（**Split**）。
- **外观调节（`Aa`）**：随时切换 **Paper**、**Night**、**Forest** 主题，选择字体（或保留原书字体），并调整字号、行距、段距和页边距。
- **按书开启 AI 翻译**：在阅读页右上角按书开关翻译。系统会先统一全书文风与专有名词，再随你的阅读进度提前翻译后续页面，润色定稿后呈现。
- **悬浮术语管理（Book terms）**：划词即可固定译名，或打开悬浮抽屉随时修改术语、统一前后译法，不打断当前排版。
- **本地 API 用量统计**：在 **Settings** 查看各模型的累计 token 消耗，在阅读页 `···` 菜单底部查看当前书籍消耗。

## 快速开始

### macOS

在 Finder 中打开项目目录，双击 `DuoReader Launcher.app`（备用：`start-duoreader.command`），脚本会自动安装依赖、启动服务并打开浏览器。

### 命令行（需 Node.js 20+）

```bash
npm install
npm run dev
```

打开 `http://localhost:5173`，进入 **Settings** 填入兼容 OpenAI 的 **Base URL**、**API key** 和 **Model**（可选配更强的 **Dossier model** 用于全书术语与文风分析）。凭证仅保存在本地浏览器，直连需要目标 API 端点允许 CORS。

## 开发与测试

```bash
npm run build             # 类型检查与生产构建
npm test                  # 离线属性与回归测试
npm run eval:translation  # 运行 5 轴翻译质量评测
```

## 开源协议

[MIT](./LICENSE)
