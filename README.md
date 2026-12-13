# VtoW — 语音转写·会议版

🔗 **https://unplage.github.io/vtow/**

离线优先的语音转写 PWA。实时录音与文件上传在浏览器本地完成推理（Whisper ONNX），
也可切换到云端 ASR（MiMo / SiliconFlow / 自定义兼容接口）。无服务器、无账号、无构建步骤。

---

## 功能

| 功能 | 说明 |
|------|------|
| **实时录音转写** | AudioWorklet 直接采集 16 kHz PCM，3–15 秒按停顿切窗增量推理，复杂度 O(n)；录音分块边录边落盘 |
| **文件上传转写** | 拖拽/选择音频（最长 2 小时）→ 按 30 秒无重叠分块，支持取消、重试、进度与预计剩余时间 |
| **中断恢复** | 录音中崩溃/关页后，下次启动自动恢复已写入的音频分块与已识别文本 |
| **双模式切换** | 本地离线推理 / 云端多服务商 ASR |
| **四档本地模型** | Tiny / Base / Small / Turbo（后两者按需下载并缓存） |
| **三档云端服务商** | MiMo、SiliconFlow、自定义 OpenAI 兼容接口 |
| **多格式导出** | TXT / SRT / VTT / JSON / 原始音频，单条与全量 |
| **历史管理** | 全文搜索、分页、内联编辑、批量删除、音频缺失降级 |
| **双语界面** | 界面语言（中/英）与识别语言分离设置 |
| **PWA 能力** | 安装到桌面、离线运行、分享目标、文件关联、快捷方式、主题化图标 |
| **可访问性** | 键盘可达、读屏播报、44px 触控目标、安全区适配、减少动效 |
| **无外部依赖** | 推理引擎、图标、字体全部自托管，离线可用 |

---

## 离线能力

| 资源 | 离线可用 | 说明 |
|------|:--:|------|
| 应用外壳（HTML/CSS/JS/图标） | ✅ | Service Worker 预缓存 |
| 推理引擎（Transformers.js + ONNX Runtime WASM） | ✅ | `vendor/` 自托管，SW cache-first |
| 繁简转换（OpenCC） | ✅ | `vendor/opencc/` 自托管 |
| Tiny / Base 模型权重 | ✅ | 随仓库分发，首次加载后写入 IndexedDB 模型缓存 |
| Small / Turbo 模型权重 | ⚠️ | 需首次联网下载（约 250 MB / 800 MB），4 MB 分块写入并支持断点续传 |
| 云端 ASR | ❌ | 按需联网 |

**首次使用建议**：联网打开一次以缓存模型与引擎权重，之后即可完全离线使用本地模式。

---

## 模型

### 本地模型（离线）

| 模型 | 大小 | 特点 | 分发方式 |
|------|------|------|---------|
| `whisper-tiny` | ~40 MB | 最快，精度最低 | 随仓库分发 |
| `whisper-base` | ~75 MB | **默认推荐**，速度与精度平衡 | 随仓库分发 |
| `whisper-small` | ~250 MB | 高精度 | 按需下载，缓存后离线 |
| `whisper-large-v3-turbo` | ~800 MB | 最高精度 | 按需下载，缓存后离线 |

> Whisper 单次输入上限 30 秒。实时模式使用最长 15 秒窗口，检测到尾部停顿可提前切分；文件上传按 30 秒分块，**分块之间不重叠**（重叠会导致边界内容重复）。

### 云端模型

| 服务商 | 默认模型 | 接口类型 | 计费 |
|--------|----------|----------|------|
| MiMo | `mimo-v2.5-asr` | `chat/completions` | ¥0.5/小时 |
| SiliconFlow | `FunAudioLLM/SenseVoiceSmall` | `/audio/transcriptions` | 按官方定价 |
| 自定义 | 自填 | 可选 | 取决于服务商 |

> 云端模式会把音频上传至所选服务商。API Key 仅保存在本机 `localStorage`，不会同步到任何服务器。

---

## 技术栈

- **前端**：原生 HTML/CSS/ES Modules，零依赖、零构建
- **推理**：[Transformers.js v3.7.5](https://huggingface.co/docs/transformers.js) + ONNX Runtime Web 1.22（WASM）
- **模型**：[Xenova Whisper ONNX 量化版](https://huggingface.co/models?library=onnx&sort=downloads&search=whisper)，`dtype: q8` / `device: wasm` 固定
- **音频**：AudioWorklet 采集 → biquad 低通 + 线性重采样 → 16 kHz 单声道 PCM
- **存储**：IndexedDB `vtow-db` v4（元数据、音频分表；录音会话与分块用于崩溃恢复；模型 4 MB 分块缓存，支持 Range 断点续传与 `storage.persist()`）
- **PWA**：Service Worker（版本化 cache-first 外壳与静态资源 / cache-first 引擎文件；新版本由用户确认后激活）

---

## 文件结构

```
vtow/
├── index.html              # 应用外壳
├── offline.html            # 离线兜底页
├── manifest.json           # PWA 清单
├── sw.js                   # Service Worker
├── css/style.css           # 样式（亮/暗/系统主题、无障碍、安全区）
├── icons/                  # PWA 图标（any / maskable / monochrome / apple / favicon）
├── js/
│   ├── app.js              # 编排：状态、录音流程、UI 绑定
│   ├── config.js           # 模型与服务商目录、存储键、音频参数
│   ├── i18n.js             # 全部界面文案（中/英）
│   ├── util.js             # 转义、时间/字节格式化、导出、图标
│   ├── ui.js               # 主题、Toast、模态框
│   ├── pwa.js              # 安装、更新、分享、快捷方式
│   ├── recorder.js         # 麦克风采集（MediaRecorder + AudioWorklet）
│   ├── pcm-worklet.js      # AudioWorklet 处理器（重采样到 16 kHz）
│   ├── uploader.js         # 解码、重采样、分块
│   ├── transcription.js    # 本地/云端转写门面
│   ├── worker.js           # 本地推理 Worker（Web Worker）
│   ├── cloud.js            # 云端 ASR 客户端
│   ├── storage.js          # IndexedDB v4（recordings/audioBlobs/sessions/chunks/appMeta）
│   └── history.js          # 历史列表、搜索、分页、导出
├── models/Xenova/          # 本地 Whisper 权重（tiny / base）
├── tools/                  # 构建工具（仅维护 vendor/ 时需要）
│   ├── build-vendor.mjs
│   └── package.json
└── vendor/                 # 自托管推理引擎（离线关键路径）
    ├── transformers/transformers.bundle.js
    ├── transformers/ort-wasm-simd-threaded.jsep.{mjs,wasm}
    └── opencc/opencc.esm.js
```

---

## 部署

### GitHub Pages

1. Fork 或克隆本仓库
2. `Settings → Pages → Source: main 分支`
3. 访问 `https://<user>.github.io/vtow/`

> 清单中的 `start_url` / `scope` 均为相对路径，部署到任意子路径都可用。

### 本地开发

```bash
git clone https://github.com/unplage/vtow.git
cd vtow
python3 -m http.server 8080
# 打开 http://localhost:8080/
```

> 通过 HTTPS 或 `http://localhost` 访问；`file://` 下 Service Worker、Worker 与录音不可用。

---

## 使用说明

### 实时录音转写

1. 选择模式（本地/云端）与模型
2. 选择识别语言（自动 / 中文 / 英文）
3. 点击「开始」或按 `Space`
4. 实时查看带时间戳的转写
5. 点击「停止」——**即使没有识别到语音，录音也会被保存**

> 录音期间音频分块与转写进度会持续写入 IndexedDB；若页面崩溃或被关闭，下次启动会恢复为带 `interrupted` 标记的记录。多个标签页同时录音会被 Web Locks 阻止（不支持时退化为时间阈值判断）。

### 文件上传转写

1. 点击上传区或直接拖入音频文件
2. 自动按 30 秒分块处理（无重叠，无重复文本；最长 2 小时）
3. 也可以从系统「分享」菜单把音频发送到本应用

> 上传过程中可点击「取消上传」。取消或失败时会保留已识别的分块结果，并标记为未完成。ONNX 推理本身无法强行中断，取消只保证不再采用迟到结果。

> 清除模型缓存会删除所有已缓存模型（含随应用分发的 Tiny / Base）；转写历史与录音不受影响，但离线使用本地模型前需重新联网缓存。

### 云端模式

1. 切到「云端」
2. 选择服务商，填入 API Key / 接口地址 / 模型名称后保存
3. 开始录音或上传文件

---

## 快捷键

| 按键 | 功能 |
|------|------|
| `Space` | 开始 / 停止录音 |
| `Ctrl/⌘ + E` | 导出全部 TXT |
| `Ctrl/⌘ + F` | 聚焦搜索框 |
| `Ctrl/⌘ + T` | 切换主题（跟随系统 → 浅色 → 深色） |

---

## 浏览器支持

Chrome / Edge 90+ · Safari 16.4+ · Firefox 110+

> 录音需要 `MediaRecorder` + `getUserMedia` + `AudioWorklet`，要求 HTTPS 或 localhost。多标签页录音锁依赖 Web Locks（不支持时使用 15 秒空闲阈值）。上传/录音期间识别语言、模式、模型与云端配置会被锁定，避免半途切换。

---

## 维护

### 更新推理引擎

```bash
cd tools
npm install
node build-vendor.mjs
```

脚本会下载固定版本的 npm 包、用 esbuild 打包为自包含 ESM、把 ONNX Runtime 的
WASM 路径改写为本地路径，并把产物写入 `vendor/`。**产物需要提交到仓库**，
应用本身没有构建步骤。

---

## 许可

MIT
