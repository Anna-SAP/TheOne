"""开发用：在 22.05 kHz 上跑 Spleeter（STFT 2048/512，幅度 ×2 对齐 44.1k 的量级），和 44.1k 流程比。
用法: python sep22.py <in22k.wav> <outdir> <tag> [--overlap 32] [--model path] [--scale 2.0]
"""
import sys, argparse, numpy as np, soundfile as sf, onnxruntime as ort
ap = argparse.ArgumentParser(); ap.add_argument('wav'); ap.add_argument('out'); ap.add_argument('tag')
ap.add_argument('--overlap', type=int, default=0); ap.add_argument('--scale', type=float, default=2.0)
ap.add_argument('--model', default='/tmp/s2p-work/models/spleeter/sherpa-onnx-spleeter-2stems/vocals.onnx')
a = ap.parse_args()
N, HOP, F, T = 2048, 512, 1024, 512
x, sr = sf.read(a.wav, dtype='float32', always_2d=True); assert sr == 22050; x = x.T
w = (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(N) / N)).astype(np.float32)
def stft(v):
    v = np.concatenate([np.zeros(N, np.float32), v]); nfr = int(np.ceil(len(v) / HOP))
    v = np.concatenate([v, np.zeros(nfr * HOP + N - len(v), np.float32)])
    idx = np.arange(N)[None, :] + HOP * np.arange(nfr)[:, None]
    return np.fft.rfft(v[idx] * w, axis=1).astype(np.complex64)
def istft(S, n):
    fr = np.fft.irfft(S, n=N, axis=1) * w; out = np.zeros(S.shape[0] * HOP + N, np.float64)
    for i in range(S.shape[0]): out[i * HOP:i * HOP + N] += fr[i]
    return (out * 2 / 3)[N:N + n].astype(np.float32)
S = np.stack([stft(x[0]), stft(x[1])]); mag = np.abs(S[:, :, :F]) * a.scale
so = ort.SessionOptions(); so.intra_op_num_threads = 4
sess = ort.InferenceSession(a.model, so, providers=['CPUExecutionProvider'])
nfr = mag.shape[1]; mask = np.zeros_like(mag)
ov = a.overlap; step = T - 2 * ov
pos = 0
while pos < nfr:
    s0 = pos - ov; seg = np.zeros((2, 1, T, F), np.float32)
    a0, a1 = max(0, s0), min(nfr, s0 + T)
    seg[:, 0, a0 - s0:a1 - s0] = mag[:, a0:a1]
    y = sess.run(None, {'x': seg})[0][:, 0]
    m = np.clip(y / (seg[:, 0] + 1e-9), 0, 1)
    k0, k1 = pos, min(nfr, pos + step)
    mask[:, k0:k1] = m[:, k0 - s0:k1 - s0]
    pos += step
full = np.zeros(S.shape, np.float32); full[:, :, :F] = mask
voc = np.stack([istft(S[c] * full[c], x.shape[1]) for c in range(2)])
sf.write(f'{a.out}/vocals_{a.tag}.wav', voc.T, sr, subtype='PCM_16'); sf.write(f'{a.out}/accomp_{a.tag}.wav', (x - voc).T, sr, subtype='PCM_16')
print(a.tag, 'frames', nfr, 'mask mean', float(mask.mean()))
