"""开发用：比较权重存储精度对输出的影响（计算始终是 fp32）。
把 Conv / ConvTranspose 的权重换成 fp16 取整或逐通道 int8 / int6 线性量化后再还原成 fp32，另存模型，跑同一首歌。
用法: python quant_test.py <fp32.onnx> <outdir>
"""
import sys, onnx, numpy as np
from onnx import numpy_helper as nh

src, outdir = sys.argv[1], sys.argv[2]

def variant(kind):
    m = onnx.load(src)
    stats = []
    for t in m.graph.initializer:
        a = nh.to_array(t).astype(np.float32)
        if a.ndim != 4:
            continue
        if kind == 'fp16':
            b = a.astype(np.float16).astype(np.float32)
        else:
            bits = int(kind[3:])
            qmax = 2 ** (bits - 1) - 1
            # Conv: [out, in, kh, kw] 逐 out 通道；ConvTranspose: [in, out, kh, kw] 逐 out 通道（轴 1）
            axis = 1 if t.name.startswith('up') and not t.name.startswith('up7') else 0
            red = tuple(i for i in range(4) if i != axis)
            s = np.max(np.abs(a), axis=red, keepdims=True) / qmax
            s[s == 0] = 1
            b = (np.clip(np.round(a / s), -qmax, qmax) * s).astype(np.float32)
        err = 10 * np.log10(np.sum(a ** 2) / (np.sum((a - b) ** 2) + 1e-20))
        stats.append((t.name, err))
        t.CopyFrom(nh.from_array(b, t.name))
    p = f'{outdir}/vocals_sim_{kind}.onnx'
    onnx.save(m, p)
    print(kind, 'weight SNR dB:', ' '.join(f'{n.split(".")[0]}={e:.0f}' for n, e in stats))
    return p

for k in ['fp16', 'int8', 'int7', 'int6']:
    variant(k)
