# VtoW — 语音转写离线版 PWA

单页 PWA，原生 HTML/CSS/ES Modules —— 无打包器、无框架、无运行时外部依赖。

## 关键文件

- `index.html` — 应用外壳（模板 + 内联 SVG 图标 sprite）
- `sw.js` — Service Worker（版本化 cache-first 外壳/静态资源 / `vendor/` cache-first；手动激活新版本；所有相对 URL 以 `self.registration.scope` 解析）
- `offline.html` — 离线兜底页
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
       ├─ js/storage.js   IndexedDB v4（记录/音频/录音会话分块/应用元数据）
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
- **Worklet 批量发送 + flush**：每 2048 样本 `postMessage` 一次；停止时先发 `{type:'flush'}` 并等 ack，再停 MediaRecorder，最后统一 drain `pending`。
- **录音会话增量落盘**：`MediaRecorder` 每秒 chunk 写入 `sessionChunks`，5 秒心跳 `touchRecordingSession`；每个识别窗口后把分段写回会话；启动时恢复空闲超过 `sessionRecoverAfterMs` 的会话。用 Web Locks `vtw-recording-session` 防止多标签页同时录音/互相恢复。
- **配置快照**：开始录音时冻结 `state.sessionConfig`（语言/模式/模型/云端配置）；`isBusy()`（starting/recording/stopping/saving/uploading）期间禁止改配置。
- **上传取消不是硬中断**：可以停止后续分块并忽略迟到结果，但 ONNX 推理本身无法 abort；失败/取消保存已产生的分段并标记 `interrupted`。
- **模型权重只有一套持久缓存**：`vtw-model-cache`（IndexedDB，4 MB 分块，支持 Range 断点续传）。Worker 的 fetch 补丁同时拦截 Hugging Face 与同源 `/models/`；Transformers.js 自带的 `transformers-cache` 已通过 `env.useBrowserCache=false` 关闭，避免双份占用。
- **Service Worker 缓存名带作用域**：`pwa-cache::<scope>::<version>`，清理时只删本作用域的缓存，不要影响同域其他 PWA。外壳/静态资源使用 cache-first，安装不再 `skipWaiting`，靠更新横幅让用户激活新版本，避免旧壳配新 JS。
- **持久化存储**：启动时调用 `navigator.storage.persist()`；否则大模型仍可能被浏览器回收。IndexedDB v4 迁移必须幂等，并用 `appMeta.legacyMigrated` 标记旧库迁移。
- **PCM 重采样必须跨 `process()` 保持相位**：`pcm-worklet.js` 的 `inIndex`/`nextOut` 是绝对位置，不能每个音频块从 0 重新开始，否则只有第一块有声音。
- **改动了静态资源后**：同时递增 `js/config.js` 的 `APP_VERSION` 与 `sw.js` 的 `VERSION`，否则用户拿到旧壳 + 新 JS。当前版本 `2.2.0` / `v2.2.0`，DB v4。

## 数据存储

| 位置 | 内容 |
|------|------|
| IndexedDB `vtow-db` / `recordings` | 转写元数据、分段、时间戳、`searchText`、`legacyId` |
| IndexedDB `vtow-db` / `audioBlobs` | 录音音频（与元数据分表，避免列表渲染时加载大对象） |
| IndexedDB `vtow-db` / `recordingSessions` + `sessionChunks` | 录音中的会话与音频分块，用于崩溃恢复 |
| IndexedDB `vtow-db` / `appMeta` | 迁移标记等应用级元数据 |
| IndexedDB `vtw-model-cache` | 远程与同源 `/models/` 模型文件的分块断点续传缓存 |
| Cache API `transformers-cache` | 仅旧版本遗留；当前版本不再写入，清除模型缓存时会删除 |
| Cache API `pwa-cache::<scope>::<version>` | 应用外壳与 `vendor/` 资源 |
| Cache API `vtow-share::<scope>` | 系统分享目标暂存的音频/文本，读取后删除 |
| localStorage `vtw-*` | 界面/识别语言、主题、模式、服务商与 API 配置 |

旧版数据库 `VoiceTranscriptDB_v2` 的数据在首次启动时自动迁移到新结构。
