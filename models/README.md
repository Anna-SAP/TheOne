# Song2Prompt 的两个模型文件

两个文件都只在用户放进一首歌之后才下载，下载一次后存进浏览器缓存。它们由 `tools/build_models.py` 从公开发布的开源模型生成，许可全文见同目录的 `LICENSE`。

| 文件 | 用途 | 字节数 | 原模型与许可 |
| --- | --- | --- | --- |
| `spleeter-vocals-q8.s2pm.gz` | 把人声和伴奏分开 | 8,362,814 | Deezer Spleeter 的 2stems 预训练模型里的人声网络，MIT，Copyright (c) 2019-present, Deezer SA.（<https://github.com/deezer/spleeter>） |
| `ced-tiny-q8.s2pm.gz` | 在伴奏轨上认声音类别和乐器 | 5,305,647 | CED-tiny（Dinkel 等，《CED: Consistent Ensemble Distillation for Audio Tagging》，<https://github.com/RicherMans/CED>），Apache-2.0 |

两个模型的 ONNX 文件都取自 sherpa-onnx 项目（<https://github.com/k2-fsa/sherpa-onnx>，Apache-2.0）发布的导出：`sherpa-onnx-spleeter-2stems/vocals.onnx` 和 `sherpa-onnx-ced-tiny-audio-tagging-2024-04-19/model.onnx`。

## 相对原模型改了什么

这两个文件不是原模型的原样拷贝，改动如下（做法见 `tools/build_models.py` 开头的说明）：

- **输入输出**　人声分离模型改成只接收两个声道的幅度谱（前 1024 个频点、512 帧），输出 0–1 的软掩码；短时傅里叶变换和逆变换移到了 `js/sepcore.js`。声音类别模型改成接收 10 秒的 64 维梅尔分贝谱，除了 527 类的分数，还输出分类层之前的 192 维向量。
- **权重量化**　大的权重矩阵按输出通道量化成 8 位整数（每个通道一个步长），偏置和归一化参数保持 32 位浮点。浏览器里先还原成 32 位浮点再运算。
- **文件格式**　计算图和权重装进本项目自己的容器（文件头 `S2PM`），再用 gzip 压缩。解压后的内容在使用前按 `js/separate.js` 清单里的 SHA-256 校验。

量化对结果的影响是实测过的：同一首 4 分钟的流行歌，分别用 16 位浮点权重和 8 位量化权重分离，人声相对同一份参考分轨的信号失真比（SDR）是 7.9 dB 和 8.0 dB，没有可测的损失；两份输出彼此的差比信号低 26 dB。量化到 6 位时才明显变差（7.5 dB）。

## 和这两个模型配套的数据

- `js/tagdata.js` 里的 527 个类别名来自 AudioSet（Google）的类别表。
- `js/tagdata.js` 里的 20 个乐器分类器是在声音类别模型的 192 维向量上训练的，训练和测试数据是 OpenMIC-2018（Humphrey、Durand、McFee，ISMIR 2018，CC BY 4.0）。数据本身不在仓库里，训练脚本是 `tools/train_probe.py`。
- 分离质量的估计公式和各项人声读数的可靠程度，是用 MUSDB18-HQ 的 87 个片段标定的（`tools/calibrate.py`、`tools/calibrate_voice.js`）。数据本身不在仓库里，仓库里只有标定得到的系数和分位数。
