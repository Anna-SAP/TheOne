# ONNX Runtime Web（WebAssembly 推理引擎）

Song2Prompt 用它在浏览器里运行人声分离模型和声音类别模型。只在用户放进一首歌之后才由后台线程加载，首屏不加载。

| 文件 | 来源 | 字节数 |
| --- | --- | --- |
| `ort.wasm.min.js` | npm 包 `onnxruntime-web@1.31.1` 的 `dist/ort.wasm.min.js`，原样 | 53,796 |
| `ort-wasm-simd-threaded.mjs` | 同一个包的 `dist/ort-wasm-simd-threaded.mjs`，原样 | 24,738 |
| `ort-wasm-simd-threaded.wasm.gz` | 同一个包的 `dist/ort-wasm-simd-threaded.wasm`，只做了 gzip 压缩，内容没改 | 3,799,557 |

- 许可：MIT，Copyright (c) Microsoft Corporation，全文见同目录的 `LICENSE`。
- 这个 WebAssembly 文件里还编入了 ONNX Runtime 依赖的第三方组件，它们的声明见 ONNX Runtime 源码仓库（microsoft/onnxruntime）里的 `ThirdPartyNotices.txt`。
- WebAssembly 文件下载并解压后，先按 `js/separate.js` 清单里的 SHA-256 校验，对不上就不用；三个文件在仓库里的 SHA-256 另外钉在 `test/privacy.test.js` 里，被换掉时测试会失败。
- 升级版本：换掉这三个文件，更新 `js/separate.js` 清单里 WebAssembly 文件的字节数和 SHA-256，以及 `test/privacy.test.js` 里钉住的三个校验值。
