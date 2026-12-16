"""把 sherpa-onnx 导出的 Spleeter 2stems 人声网络做成浏览器用的两个文件（开发用脚本，仓库里放一份在 tools/ 下）。

  graph.onnx   只有计算图（几十 KB）：输入 x [1, 2, 512, 1024]（两个声道的幅度谱，前 1024 个频点），
               输出 mask [1, 2, 512, 1024]（sigmoid 软掩码，0–1）。权重全部标成外部数据 w.bin。
  权重容器     卷积 / 反卷积的权重按输出通道做 8 位对称线性量化（每通道一个 float32 的步长），
               其余小张量（偏置、BN）保持 float32。浏览器里先还原成 float32，再作为 w.bin 交给 onnxruntime。

容器格式（小端）：
  'S2PM' | u32 版本 | u32 头部 JSON 的字节数 | 头部 JSON（UTF-8）| 载荷
  头部 JSON: { graph:{off,len}, external:{name:'w.bin', bytes}, tensors:[{name, dims, off(在 w.bin 里), q?:{axis, dataOff, scaleOff}, f?:{dataOff}}] }
  载荷里的偏移都相对载荷起点。

用法: python build_model.py <vocals.onnx> <outdir> [--bits 8]
"""
import sys, json, struct, argparse, hashlib, numpy as np, onnx
from onnx import numpy_helper as nh, helper, TensorProto

ap = argparse.ArgumentParser(); ap.add_argument('src'); ap.add_argument('out'); ap.add_argument('--bits', type=int, default=8)
a = ap.parse_args()

m = onnx.load(a.src)
g = m.graph

# ---- 1. 改图：输入直接是 [1, 2, 512, 1024]，输出 sigmoid 掩码 ----
first_t = [n for n in g.node if n.op_type == 'Transpose' and list(n.input) == ['x']][0]
inner = first_t.output[0]
sig = [n for n in g.node if n.op_type == 'Sigmoid'][0]
mul = [n for n in g.node if n.op_type == 'Mul' and sig.output[0] in n.input][0]
last_t = [n for n in g.node if n.op_type == 'Transpose' and mul.output[0] in n.input][0]
for n in (first_t, mul, last_t):
    g.node.remove(n)
for n in g.node:
    for i, name in enumerate(n.input):
        if name == inner: n.input[i] = 'x'
sig.output[0] = 'mask'
del g.input[:]; del g.output[:]
g.input.append(helper.make_tensor_value_info('x', TensorProto.FLOAT, [1, 2, 512, 1024]))
g.output.append(helper.make_tensor_value_info('mask', TensorProto.FLOAT, [1, 2, 512, 1024]))
del m.metadata_props[:]
for k, v in [('source', 'deezer/spleeter 2stems (vocals U-Net), ONNX export from k2-fsa/sherpa-onnx'), ('license', 'MIT'),
             ('input', 'x: magnitude spectrogram [1, 2 channels, 512 frames, 1024 bins], 44.1 kHz / n_fft 4096 / hop 1024 scale'),
             ('output', 'mask: soft vocal mask in [0, 1], same shape')]:
    p = m.metadata_props.add(); p.key = k; p.value = v
onnx.checker.check_model(m)

# ---- 2. 化简：形状固定以后，那些拼 padding 的 Constant / Slice / Cast 都能折掉 ----
import onnxslim
m = onnxslim.slim(m)
onnx.checker.check_model(m)
g = m.graph
print('ops after slim:', {k: sum(1 for n in g.node if n.op_type == k) for k in sorted({n.op_type for n in g.node})})

# ---- 3. 权重拿出来：图里只留引用，数据进容器 ----
inits = list(g.initializer)
ext_off = 0
tensors, payload = [], bytearray()
def put(b):
    off = len(payload); payload.extend(b)
    while len(payload) % 4: payload.append(0)
    return off
qmax = 2 ** (a.bits - 1) - 1
conv_axis = {}
for n in g.node:
    if n.op_type == 'Conv': conv_axis[n.input[1]] = 0
    if n.op_type == 'ConvTranspose': conv_axis[n.input[1]] = 1
total_q = total_f = 0
for t in inits:
    arr = nh.to_array(t)
    if arr.dtype != np.float32:
        continue  # 整数常量（pads 之类）留在图里
    if arr.size < 64 and t.name not in conv_axis:
        continue  # 很小的张量也留在图里
    entry = {'name': t.name, 'dims': list(arr.shape), 'off': ext_off}
    if t.name in conv_axis and arr.ndim == 4 and arr.size >= 1024:
        ax = conv_axis[t.name]
        red = tuple(i for i in range(4) if i != ax)
        s = (np.max(np.abs(arr), axis=red) / qmax).astype(np.float32)
        s[s == 0] = 1
        shape = [1, 1, 1, 1]; shape[ax] = -1
        q = np.clip(np.round(arr / s.reshape(shape)), -qmax, qmax).astype(np.int8)
        entry['q'] = {'axis': ax, 'dataOff': put(q.tobytes()), 'scaleOff': put(s.tobytes())}
        total_q += arr.size
    else:
        entry['f'] = {'dataOff': put(arr.astype('<f4').tobytes())}
        total_f += arr.size
    tensors.append(entry)
    # 图里换成外部数据引用
    t.ClearField('raw_data'); t.ClearField('float_data')
    t.data_location = TensorProto.EXTERNAL
    del t.external_data[:]
    for k, v in [('location', 'w.bin'), ('offset', str(ext_off)), ('length', str(arr.size * 4))]:
        e = t.external_data.add(); e.key = k; e.value = v
    ext_off += arr.size * 4

graph_bytes = m.SerializeToString()
graph_off = put(graph_bytes)
header = {'format': 's2p-model', 'version': 1, 'bits': a.bits, 'graph': {'off': graph_off, 'len': len(graph_bytes)},
          'external': {'name': 'w.bin', 'bytes': ext_off}, 'tensors': tensors,
          'io': {'input': 'x', 'output': 'mask', 'shape': [1, 2, 512, 1024]},
          'stft': {'sampleRate': 22050, 'nFft': 2048, 'hop': 512, 'bins': 1024, 'frames': 512, 'scale': 2.0}}
hj = json.dumps(header, separators=(',', ':')).encode()
while len(hj) % 4: hj += b' '
blob = b'S2PM' + struct.pack('<II', 1, len(hj)) + hj + bytes(payload)
name = f'{a.out}/spleeter-vocals-q{a.bits}.s2pm'
open(name, 'wb').write(blob)
open(f'{a.out}/graph.onnx', 'wb').write(graph_bytes)
print(f'graph {len(graph_bytes)} B, quantized params {total_q}, float params {total_f}, container {len(blob)} B ({len(blob)/1e6:.2f} MB), external fp32 {ext_off} B')
print('sha256', hashlib.sha256(blob).hexdigest())

# ---- 4. 自检：按容器还原出 w.bin，用 onnxruntime 跑，和原模型的掩码比 ----
import onnxruntime as ort
w = np.zeros(ext_off // 4, np.float32)
base = 12 + len(hj)
for e in tensors:
    n = int(np.prod(e['dims'])); o = e['off'] // 4
    if 'q' in e:
        ax = e['q']['axis']; ch = e['dims'][ax]
        q = np.frombuffer(blob, np.int8, n, base + e['q']['dataOff']).reshape(e['dims']).astype(np.float32)
        s = np.frombuffer(blob, '<f4', ch, base + e['q']['scaleOff'])
        shape = [1] * 4; shape[ax] = -1
        w[o:o + n] = (q * s.reshape(shape)).ravel()
    else:
        w[o:o + n] = np.frombuffer(blob, '<f4', n, base + e['f']['dataOff'])
open(f'{a.out}/w.bin', 'wb').write(w.tobytes())
sess = ort.InferenceSession(f'{a.out}/graph.onnx', providers=['CPUExecutionProvider'])
ref = ort.InferenceSession(a.src, providers=['CPUExecutionProvider'])
rng = np.random.default_rng(0)
x = (np.abs(rng.standard_normal((1, 2, 512, 1024))) * np.linspace(8, 0.05, 1024)[None, None, None, :]).astype(np.float32)
mk = sess.run(None, {'x': x})[0]
y = ref.run(None, {'x': x.transpose(1, 0, 2, 3)})[0].transpose(1, 0, 2, 3)
mref = y / (x + 1e-9)
print('mask range', float(mk.min()), float(mk.max()), ' mean |mask - fp32 mask|', float(np.mean(np.abs(mk - mref))), ' max', float(np.max(np.abs(mk - mref))))
