"""把两个开源模型做成 Song2Prompt 在浏览器里用的文件（models/*.s2pm.gz）。只在重新生成模型文件时才需要跑，页面本身不依赖 Python。

  spleeter   Deezer Spleeter 2stems 的人声 U-Net（MIT）。ONNX 取自 k2-fsa/sherpa-onnx 的导出：
             sherpa-onnx-spleeter-2stems/vocals.onnx
             改成：输入 x [1, 2, 512, 1024]（两个声道的幅度谱，前 1024 个频点）→ 输出 mask [1, 2, 512, 1024]（0–1 的软掩码）
  ced        CED-tiny 声音事件标签器（Apache-2.0，RicherMans/CED；AudioSet 527 类）。ONNX 取自 k2-fsa/sherpa-onnx 的导出：
             sherpa-onnx-ced-tiny-audio-tagging-2024-04-19/model.onnx
             改成：输入 feats [1, 64, 1000]（10 秒的 64 维 mel 分贝谱）→ 输出 logits [1, 527] 和 embed [1, 192]（分类层之前的向量）

两个模型的做法一样：计算图单独存（几十 KB），权重拿出来。大的权重矩阵按输出通道做 8 位对称线性量化
（每个通道一个 float32 步长），偏置、归一化参数这些小张量保持 float32。浏览器里先把权重还原成 float32，
再作为外部数据交给 onnxruntime，所以运算仍是 float32，只是权重的取值被量化过。

容器格式（小端）：
  'S2PM' | u32 版本(1) | u32 头部 JSON 的字节数 | 头部 JSON（UTF-8，用空格补到 4 的倍数）| 载荷
  头部 JSON:
    { format:'s2p-model', version:1, bits:8, name,
      graph:{off,len}, external:{name:'w.bin', bytes},
      tensors:[{name, dims, off(在 w.bin 里的字节偏移), q?:{axis, dataOff, scaleOff}, f?:{dataOff}}],
      io:{...}, ... }
  载荷里的偏移都相对载荷起点。还原：w = int8 × 这个通道的步长。

用法:
  python tools/build_models.py spleeter <vocals.onnx> <outdir>
  python tools/build_models.py ced <model.onnx> <outdir>
依赖: numpy onnx onnxslim onnxruntime（onnxruntime 只用于最后的自检）
"""
import sys, json, struct, hashlib, gzip, argparse
import numpy as np, onnx
from onnx import numpy_helper as nh, helper, TensorProto

BITS = 8


def spleeter_graph(m):
    """输入直接是 [1, 2, 512, 1024]，输出 sigmoid 掩码；去掉原图里前后的转置和『掩码 × 输入』"""
    g = m.graph
    first_t = [n for n in g.node if n.op_type == 'Transpose' and list(n.input) == ['x']][0]
    inner = first_t.output[0]
    sig = [n for n in g.node if n.op_type == 'Sigmoid'][0]
    mul = [n for n in g.node if n.op_type == 'Mul' and sig.output[0] in n.input][0]
    last_t = [n for n in g.node if n.op_type == 'Transpose' and mul.output[0] in n.input][0]
    for n in (first_t, mul, last_t):
        g.node.remove(n)
    for n in g.node:
        for i, name in enumerate(n.input):
            if name == inner:
                n.input[i] = 'x'
    sig.output[0] = 'mask'
    del g.input[:]
    del g.output[:]
    g.input.append(helper.make_tensor_value_info('x', TensorProto.FLOAT, [1, 2, 512, 1024]))
    g.output.append(helper.make_tensor_value_info('mask', TensorProto.FLOAT, [1, 2, 512, 1024]))
    meta = [('source', 'deezer/spleeter 2stems (vocals U-Net), ONNX export from k2-fsa/sherpa-onnx'), ('license', 'MIT')]
    extra = {'io': {'input': 'x', 'output': 'mask', 'shape': [1, 2, 512, 1024]},
             'stft': {'sampleRate': 22050, 'nFft': 2048, 'hop': 512, 'bins': 1024, 'frames': 512, 'scale': 2.0}}
    return meta, extra


def ced_graph(m):
    """输入固定成 10 秒（1000 帧）；输出改成 sigmoid 之前的 logits，再加一个分类层之前的 192 维向量"""
    g = m.graph
    sig = [n for n in g.node if n.op_type == 'Sigmoid'][-1]
    gemm = [n for n in g.node if n.op_type == 'Gemm'][-1]
    assert sig.input[0] == gemm.output[0]
    g.node.remove(sig)
    gemm.output[0] = 'logits'
    # 分类层 = LayerNorm + 线性层；LayerNorm 的输入就是各时间片取平均后的向量
    pooled = '/ReduceMean_output_0'
    assert any(pooled in n.output for n in g.node)
    ident = helper.make_node('Identity', [pooled], ['embed'], name='embed_out')
    g.node.append(ident)
    del g.input[:]
    del g.output[:]
    g.input.append(helper.make_tensor_value_info('feats', TensorProto.FLOAT, [1, 64, 1000]))
    g.output.append(helper.make_tensor_value_info('logits', TensorProto.FLOAT, [1, 527]))
    g.output.append(helper.make_tensor_value_info('embed', TensorProto.FLOAT, [1, 192]))
    meta = [('source', 'RicherMans/CED ced-tiny (AudioSet tagger), ONNX export from k2-fsa/sherpa-onnx'), ('license', 'Apache-2.0')]
    extra = {'io': {'input': 'feats', 'outputs': ['logits', 'embed'], 'shape': [1, 64, 1000]},
             'mel': {'sampleRate': 16000, 'window': 512, 'hop': 160, 'bins': 64, 'fMin': 0, 'fMax': 8000, 'frames': 1000, 'topDb': 120}}
    return meta, extra


RECIPES = {'spleeter': (spleeter_graph, 'spleeter-vocals-q8'), 'ced': (ced_graph, 'ced-tiny-q8')}


def quant_axes(g):
    """哪些权重量化、沿哪个轴分通道：卷积 0，反卷积 1，MatMul 的右矩阵 [入, 出] 取 1，Gemm 的权重 [出, 入] 取 0"""
    ax = {}
    for n in g.node:
        if n.op_type == 'Conv': ax[n.input[1]] = 0
        elif n.op_type == 'ConvTranspose': ax[n.input[1]] = 1
        elif n.op_type == 'MatMul': ax[n.input[1]] = 1
        elif n.op_type == 'Gemm': ax[n.input[1]] = 0
    return ax


def build(kind, src, outdir):
    recipe, stem = RECIPES[kind]
    m = onnx.load(src)
    meta, extra = recipe(m)
    del m.metadata_props[:]
    for k, v in meta:
        p = m.metadata_props.add(); p.key = k; p.value = v
    onnx.checker.check_model(m)

    import onnxslim                       # 形状固定以后，拼形状用的那些小节点都能折掉
    m = onnxslim.slim(m)
    onnx.checker.check_model(m)
    g = m.graph
    print('ops:', {k: sum(1 for n in g.node if n.op_type == k) for k in sorted({n.op_type for n in g.node})})

    payload = bytearray()

    def put(b):
        off = len(payload)
        payload.extend(b)
        while len(payload) % 4:
            payload.append(0)
        return off

    qmax = 2 ** (BITS - 1) - 1
    axes = quant_axes(g)
    tensors, ext_off, total_q, total_f = [], 0, 0, 0
    for t in g.initializer:
        arr = nh.to_array(t)
        if arr.dtype != np.float32 or arr.size < 64:
            continue                      # 整数常量和很小的张量留在图里
        entry = {'name': t.name, 'dims': list(arr.shape), 'off': ext_off}
        if t.name in axes and arr.ndim >= 2 and arr.size >= 1024:
            ax = axes[t.name]
            red = tuple(i for i in range(arr.ndim) if i != ax)
            s = (np.max(np.abs(arr), axis=red) / qmax).astype(np.float32)
            s[s == 0] = 1
            shape = [1] * arr.ndim
            shape[ax] = -1
            q = np.clip(np.round(arr / s.reshape(shape)), -qmax, qmax).astype(np.int8)
            entry['q'] = {'axis': ax, 'dataOff': put(q.tobytes()), 'scaleOff': put(s.astype('<f4').tobytes())}
            total_q += arr.size
        else:
            entry['f'] = {'dataOff': put(arr.astype('<f4').tobytes())}
            total_f += arr.size
        tensors.append(entry)
        t.ClearField('raw_data'); t.ClearField('float_data')
        t.data_location = TensorProto.EXTERNAL
        del t.external_data[:]
        for k, v in [('location', 'w.bin'), ('offset', str(ext_off)), ('length', str(arr.size * 4))]:
            e = t.external_data.add(); e.key = k; e.value = v
        ext_off += arr.size * 4

    graph_bytes = m.SerializeToString()
    header = {'format': 's2p-model', 'version': 1, 'bits': BITS, 'name': stem,
              'graph': {'off': put(graph_bytes), 'len': len(graph_bytes)},
              'external': {'name': 'w.bin', 'bytes': ext_off}, 'tensors': tensors}
    header.update(extra)
    hj = json.dumps(header, separators=(',', ':')).encode()
    while len(hj) % 4:
        hj += b' '
    blob = b'S2PM' + struct.pack('<II', 1, len(hj)) + hj + bytes(payload)
    open(f'{outdir}/{stem}.s2pm', 'wb').write(blob)
    with open(f'{outdir}/{stem}.s2pm.gz', 'wb') as f:
        with gzip.GzipFile(filename='', mode='wb', fileobj=f, compresslevel=9, mtime=0) as z:
            z.write(blob)
    gz = len(open(f'{outdir}/{stem}.s2pm.gz', 'rb').read())
    print(f'{stem}: graph {len(graph_bytes)} B, quantized {total_q} params, float {total_f} params, '
          f'container {len(blob)} B, gzip {gz} B, expands to {ext_off} B of float32')
    print('sha256 (uncompressed container):', hashlib.sha256(blob).hexdigest())

    # 自检用：按容器的写法把权重还原出来，旁边存一份 graph.onnx + w.bin，onnxruntime 可以直接加载
    w = np.zeros(ext_off // 4, np.float32)
    base = 12 + len(hj)
    for e in tensors:
        n = int(np.prod(e['dims'])); o = e['off'] // 4
        if 'q' in e:
            ax = e['q']['axis']; ch = e['dims'][ax]
            q = np.frombuffer(blob, np.int8, n, base + e['q']['dataOff']).reshape(e['dims']).astype(np.float32)
            s = np.frombuffer(blob, '<f4', ch, base + e['q']['scaleOff'])
            shape = [1] * len(e['dims']); shape[ax] = -1
            w[o:o + n] = (q * s.reshape(shape)).ravel()
        else:
            w[o:o + n] = np.frombuffer(blob, '<f4', n, base + e['f']['dataOff'])
    import os
    check = f'{outdir}/{stem}-check'
    os.makedirs(check, exist_ok=True)
    open(f'{check}/graph.onnx', 'wb').write(graph_bytes)
    open(f'{check}/w.bin', 'wb').write(w.tobytes())
    return check


def selfcheck(kind, src, check):
    import onnxruntime as ort
    sess = ort.InferenceSession(f'{check}/graph.onnx', providers=['CPUExecutionProvider'])
    ref = ort.InferenceSession(src, providers=['CPUExecutionProvider'])
    rng = np.random.default_rng(0)
    if kind == 'spleeter':
        x = (np.abs(rng.standard_normal((1, 2, 512, 1024))) * np.linspace(8, 0.05, 1024)[None, None, None, :]).astype(np.float32)
        mk = sess.run(None, {'x': x})[0]
        y = ref.run(None, {'x': x.transpose(1, 0, 2, 3)})[0].transpose(1, 0, 2, 3)
        d = np.abs(mk - y / (x + 1e-9))
        print('mask vs float32 model: mean abs diff %.4f, max %.3f' % (d.mean(), d.max()))
    else:
        x = (rng.standard_normal((1, 64, 1000)) * 12 - 40).astype(np.float32)
        logits, embed = sess.run(None, {'feats': x})
        p = ref.run(None, {'feats': x})[0]
        q = 1 / (1 + np.exp(-logits))
        print('probabilities vs float32 model: max abs diff %.4f; embed shape %s' % (np.abs(p - q).max(), embed.shape))


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('kind', choices=sorted(RECIPES))
    ap.add_argument('src')
    ap.add_argument('out')
    a = ap.parse_args()
    selfcheck(a.kind, a.src, build(a.kind, a.src, a.out))
