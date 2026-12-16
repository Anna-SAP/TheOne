"""开发用（不进仓库）：用 onnxruntime 跑 Spleeter 2stems，量速度，并按几种掩码做法各出一份人声 / 伴奏。
用法: python sep_ref.py <in.wav> <outdir> [--threads N] [--variant both|vonly|vsharp] [--model path] [--acc path]
"""
import sys, time, argparse, numpy as np, soundfile as sf, onnxruntime as ort

N, HOP, F, T = 4096, 1024, 1024, 512

def stft(x):
    # x: [n] -> complex [frames, 2049]; Spleeter：前面垫一帧零，周期 Hann，pad_end
    w = 0.5 - 0.5 * np.cos(2 * np.pi * np.arange(N) / N)
    x = np.concatenate([np.zeros(N, np.float32), x])
    nfr = int(np.ceil(len(x) / HOP))
    x = np.concatenate([x, np.zeros(nfr * HOP + N - len(x), np.float32)])
    idx = np.arange(N)[None, :] + HOP * np.arange(nfr)[:, None]
    return np.fft.rfft(x[idx] * w, axis=1).astype(np.complex64)

def istft(S, n):
    w = 0.5 - 0.5 * np.cos(2 * np.pi * np.arange(N) / N)
    fr = np.fft.irfft(S, n=N, axis=1) * w
    out = np.zeros(S.shape[0] * HOP + N, np.float64)
    for i in range(S.shape[0]):
        out[i * HOP:i * HOP + N] += fr[i]
    out *= 2.0 / 3.0
    return out[N:N + n].astype(np.float32)

def run_model(sess, mag):
    # mag: [2, frames, F] -> 估计的幅度 [2, frames, F]
    nfr = mag.shape[1]
    pad = (-nfr) % T
    x = np.pad(mag, ((0, 0), (0, pad), (0, 0)))
    x = x.reshape(2, -1, T, F).astype(np.float32)
    outs = []
    for s in range(x.shape[1]):
        outs.append(sess.run(None, {'x': x[:, s:s + 1]})[0])
    y = np.concatenate(outs, axis=1).reshape(2, -1, F)
    return y[:, :nfr]

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('wav'); ap.add_argument('out')
    ap.add_argument('--threads', type=int, default=1)
    ap.add_argument('--variant', default='both')
    ap.add_argument('--model', default='/tmp/s2p-work/models/spleeter/sherpa-onnx-spleeter-2stems/vocals.onnx')
    ap.add_argument('--acc', default='/tmp/s2p-work/models/spleeter/sherpa-onnx-spleeter-2stems/accompaniment.onnx')
    ap.add_argument('--tag', default='')
    a = ap.parse_args()
    x, sr = sf.read(a.wav, dtype='float32', always_2d=True)
    assert sr == 44100
    x = x.T
    if x.shape[0] == 1: x = np.repeat(x, 2, axis=0)
    so = ort.SessionOptions(); so.intra_op_num_threads = a.threads; so.inter_op_num_threads = 1
    t0 = time.time()
    S = np.stack([stft(x[0]), stft(x[1])])  # [2, frames, 2049]
    mag = np.abs(S[:, :, :F])
    t1 = time.time()
    sv = ort.InferenceSession(a.model, so, providers=['CPUExecutionProvider'])
    t2 = time.time()
    V = run_model(sv, mag)
    t3 = time.time()
    if a.variant == 'both':
        sa = ort.InferenceSession(a.acc, so, providers=['CPUExecutionProvider'])
        A = run_model(sa, mag)
        mv = (V * V + 5e-11) / (V * V + A * A + 1e-10)
    else:
        m = V / (mag + 1e-9)
        m = np.clip(m, 0, 1)
        if a.variant == 'vonly': mv = m
        elif a.variant == 'vsharp': mv = (m * m) / (m * m + (1 - m) * (1 - m) + 1e-10)
        else: raise SystemExit('variant?')
    t4 = time.time()
    full = np.zeros(S.shape, np.float32); full[:, :, :F] = mv
    voc = np.stack([istft(S[c] * full[c], x.shape[1]) for c in range(2)])
    acc = x - voc
    t5 = time.time()
    tag = a.tag or a.variant
    sf.write(f'{a.out}/vocals_{tag}.wav', voc.T, sr, subtype='PCM_16')
    sf.write(f'{a.out}/accomp_{tag}.wav', acc.T, sr, subtype='PCM_16')
    dur = x.shape[1] / sr
    print(f'{tag}: dur {dur:.1f}s stft {t1-t0:.2f}s load {t2-t1:.2f}s infer(vocals) {t3-t2:.2f}s rest {t4-t3:.2f}s istft {t5-t4:.2f}s  threads={a.threads}  segs={int(np.ceil(mag.shape[1]/T))}  per-seg {(t3-t2)/np.ceil(mag.shape[1]/T):.2f}s')

main()
