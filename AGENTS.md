# VtoW — 语音转写离线版 PWA

单页 PWA，原生 HTML/CSS/ES Modules —— 无打包器、无框架、无运行时外部依赖。

## 关键文件

- `index.html` — 应用外壳（模板 + 内联 SVG 图标 sprite）
- `sw.js` — Service Worker（navigation network-first / 静态资源 stale-while-revalidate / `vendor/` cache-first）
- `offline.html` — 离线兜底页
- `clear.html` — 独立的 PWA 缓存/数据库清理工具
- `manifest.json` — PWA 清单（相对 `start_url`/`scope`，any + maskable + monochrome 图标，share_target / file_handlers / shortcuts）
- `icons/` — PWA 图标资源
- `vendor/` — **自托管的推理引擎**（Transformers.js 打包产物 + ONNX Runtime WASM + OpenCC）
- `models/Xenova/whisper-{tiny,base}/` — 随仓库分发的本地 Whisper 权重
- `tools/build-vendor.mjs` — 重新生成 `vendor/` 的构建脚本（维护用，应用运行不需要）

## 架构

```
index.html
  └─ js/app.js            编排：状态机、录音流程、UI 绑定
       ├─ js/config.js    模型/服务商目录、存储键、音频参数
       ├─ js/i18n.js      全部界面文案（中/英）
       ├─ js/util.js      转义、格式化、导出、图标
       ├─ js/ui.js        主题 / Toast / 模态框
       ├─ js/pwa.js       安装、更新、分享、快捷方式
       ├─ js/recorder.js  麦克风（MediaRecorder + AudioWorklet）
       │    └─ js/pcm-worklet.js   16 kHz 重采样处理器
       ├─ js/uploader.js  解码 / 重采样 / 分块
       ├─ js/transcription.js     本地 + 云端转写门面
       │    ├─ js/worker.js       本地推理 Web Worker
       │    └─ js/cloud.js        云端 ASR 客户端
       ├─ js/storage.js   IndexedDB（recordings 元数据 + audioBlobs 音频分表）
       └─ js/history.js   历史列表、搜索、分页、导出
```

## 约定

- **无构建步骤**：直接改 `js/*.js` 与 `index.html`。仅 `vendor/` 需要 `tools/build-vendor.mjs` 生成并提交。
- **不引入外部 CDN**：字体、图标、推理引擎全部自托管。`index.html` 中不得出现 `https://` 的运行时资源引用。
- **所有文案进 `js/i18n.js`**：组件里不写死中英文字符串，中英文 key 集合必须一致。
- **所有 HTML 拼接必须转义**：用 `util.js` 的 `escapeHtml()` / `icon()`。
- **Worker 内不引入第三方库**：`js/worker.js` 只能 import 仓库内路径（含 `../vendor/`）。
- **IndexedDB 变更**：`js/config.js` 的 `DB` 常量 + `js/storage.js` 的 `onupgradeneeded` 必须同步修改，并写迁移逻辑。

## 容易踩的坑

- **Transformers.js v3 用 `dtype`/`device`，不是 v2 的 `quantized`**。本项目固定 `dtype: 'q8'` + `device: 'wasm'`，否则 WebGPU 机器会去加载仓库里不存在的 `_fp16` 权重。
- **ONNX Runtime WASM 路径**：打包产物把 CDN 默认值改写为 `globalThis.__VTW_WASM_PATHS__`，`js/worker.js` 必须在 import 引擎**之前**设置它。
- **分块不能重叠**：`splitAudioChunks` 的重叠会产生重复文本。
- **实时转写用 AudioWorklet PCM，不要回退到解码整段 WebM** —— 那会让复杂度变成 O(n²)。
- **模型权重缓存有两套**：`transformers-cache`（Cache API，Transformers.js 自管）+ `vtw-model-cache`（IndexedDB，支持断点续传）。Worker 的 fetch 补丁只拦截 `huggingface.co`，同源本地 `.onnx` 不重复存储。
- **Service Worker 缓存名带作用域**：`pwa-cache::<scope>::<version>`，清理时只删本作用域的缓存，不要影响同域其他 PWA。
- **改动了静态资源后**：`sw.js` 的 `VERSION` 需要递增，否则用户拿到旧壳 + 新 JS。

## 数据存储

| 位置 | 内容 |
|------|------|
| IndexedDB `vtow-db` / `recordings` | 转写元数据、分段、时间戳 |
| IndexedDB `vtow-db` / `audioBlobs` | 录音音频（与元数据分表，避免列表渲染时加载大对象） |
| IndexedDB `vtw-model-cache` | 远程模型文件的断点续传缓存 |
| Cache API `transformers-cache` | Transformers.js 自管的模型缓存 |
| Cache API `pwa-cache::<scope>::<version>` | 应用外壳与 `vendor/` 资源 |
| localStorage `vtw-*` | 语言、主题、模式、服务商与 API 配置 |

旧版数据库 `VoiceTranscriptDB_v2` 的数据在首次启动时自动迁移到新结构。
