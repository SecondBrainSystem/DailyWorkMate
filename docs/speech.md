# Local speech / 本地语音

DailyWorkMate can use local speech recognition and synthesis, system voices, or separately configured compatible speech APIs.

## Setup

```bash
npm run companion:speech:setup
```

The scripts download the runtime, recognition and synthesis models into `companion/runtime/speech/`. This is optional, requires network access, and uses several hundred megabytes of storage. The resources are excluded from Git. Run setup before packaging to bundle the resources for the matching target platform. The current scripts and bundled runtime have been exercised on Windows x64.

In the assistant's role/voice settings, choose local speech, a suitable voice and full or summarized reading. Alternatively choose system speech, or supply your own ASR/TTS endpoint and model. Allow microphone access in the operating system to use voice input.

With local recognition, text appears in the message box while you speak, and each phrase is corrected and final about half a second after you pause; when you stop, the whole utterance is checked once more. Recognition stops by itself after about 1.2 s of silence after a finished sentence, or 2.5 s when the sentence seems unfinished; press the microphone again to stop earlier. Under **Character & voice → Words to recognize**, list names, projects and English terms you use (one per line); common development words (Terminal, Codex, git, Python …) are built in. The live models (X-ASR and Silero VAD) load in the background when the assistant opens; without them, the whole recording is transcribed after you stop. See [local speech](local-speech.md#live-recognition).

Voice input waits in the message box until you press **Send**, unless the sentence starts or ends with a send word: 发送, 发出, 运行, 执行, 提交, send, run, execute or submit. Then it is sent without pressing Send: a send word at the end as soon as you pause, one at the start when you finish speaking (so a pause inside the sentence never sends half of it). Saying only the word ("发送", "OK, send it") sends what the box already holds. A send word after a pause or comma, after a question ("当前都有哪些打开的终端发送" sends "当前都有哪些打开的终端") or after "然后/接着" or "and then" is dropped from the text; run words and send words that belong to the sentence stay ("运行测试", "发送到 T2"). Negations, question words right before the send word, and statements do not send: "不要发送", "怎么运行？", "程序正在运行", "how do I run". Sending to a terminal still follows the terminal-access approval rules.

## Components and notices

The setup includes sherpa-onnx, X-ASR live recognition with Silero VAD, SenseVoiceSmall recognition, fast Matcha/Vocos synthesis, and Kokoro synthesis, plus their required runtimes. `npm run companion:speech:live` adds the live recognition models to an existing installation. Availability and permitted use depend on each component's own license. Read `companion/runtime/speech/licenses/THIRD-PARTY-NOTICES.txt` and the model license files installed by the setup scripts.

Speech APIs are separate from the chat proxy. Local speech does not make a remotely hosted chat model local. If speech resources are missing, install them or choose an available system/API voice.

中文：执行上面的安装命令后，在助手“角色与语音”中选择本地语音。资源位于 `companion/runtime/speech/`，体积较大且不提交到 Git；打包前安装可将其随程序分发。使用麦克风需要系统授权。本地识别边说边出字，停顿约半秒后这一句经第二遍识别定稿，说完后整段再校正一次；一句话说完停顿约 1.2 秒、话没说完停顿约 2.5 秒自动结束（也可再点麦克风提前结束）。在“角色与语音 → 识别常用词”里每行填一个项目名、人名或英文术语，识别会优先采用；常见开发词（Terminal、Codex、git、Python 等）已内置。实时模型（X-ASR 与 Silero VAD）在打开助手时后台加载，已有安装可用 `npm run companion:speech:live` 补装，未安装时退回整段识别。语音输入默认留在输入框等你点“发送”；句首或句尾是“发送、发出、运行、执行、提交”或 send、run、execute、submit 时直接发送：句尾的在停顿后立即发送，句首的在说完后发送，句中停顿不会把半句发出去。只说“发送”则发送输入框里已有的内容；停顿或逗号后、问句后（“当前都有哪些打开的终端发送”发出“当前都有哪些打开的终端”）、“然后/接着”后的“发送”不计入正文；“不要发送”“怎么运行？”这类否定或提问不会发送。发往终端的内容仍按终端访问的确认规则。若不安装本地资源，可以使用系统声音或自行配置语音接口。各模型与运行时的许可证随下载资源保存。
