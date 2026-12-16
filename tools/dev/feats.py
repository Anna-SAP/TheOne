"""开发用：和浏览器端（js/tagcore.js）逐步对应的特征提取：22.05k → 16k 重采样、kaldi 式 64 维 mel 分贝谱。
直接运行则和 kaldi-native-fbank、scipy 的结果对比。"""
import numpy as np

L, M = 320, 441            # 16000 / 22050 = 320 / 441
ZEROS, ROLLOFF, BETA = 24, 0.94, 8.6

def _proto():
    half = ZEROS * M                      # 上采样率下的半长
    n = np.arange(-half, half + 1, dtype=np.float64)
    fc = ROLLOFF / M                      # 归一化截止（相对上采样后的奈奎斯特 = 1）
    h = fc * np.sinc(fc * n) * np.kaiser(2 * half + 1, BETA)
    return h * L, half

_H, _HALF = _proto()

def resample(x):
    """x: float32 一维 22.05k → 16k。输出第 k 个样点对应输入位置 k·441/320"""
    n_out = int(np.floor(len(x) * L / M))
    taps = (2 * _HALF) // L + 2
    out = np.zeros(n_out, np.float64)
    k = np.arange(n_out)
    u = k * M                             # 上采样网格上的位置
    j0 = np.ceil((u - _HALF) / L).astype(np.int64)
    for t in range(taps):
        j = j0 + t
        idx = u - j * L + _HALF           # 原型滤波器里的下标
        ok = (idx >= 0) & (idx <= 2 * _HALF) & (j >= 0) & (j < len(x))
        out[ok] += x[j[ok]] * _H[idx[ok]]
    return out.astype(np.float32)

N, HOP, BINS, FMAX, SR = 512, 160, 64, 8000.0, 16000

def _mel(f): return 1127.0 * np.log(1.0 + f / 700.0)

def _bank():
    nb = N // 2
    lo, hi = _mel(0.0), _mel(FMAX)
    d = (hi - lo) / (BINS + 1)
    mel = _mel(np.arange(nb) * SR / N)
    W = np.zeros((BINS, nb), np.float64)
    for b in range(BINS):
        l, c, r = lo + b * d, lo + (b + 1) * d, lo + (b + 2) * d
        up = (mel > l) & (mel <= c); dn = (mel > c) & (mel < r)
        W[b, up] = (mel[up] - l) / (c - l); W[b, dn] = (r - mel[dn]) / (r - c)
    return W

_W = _bank()
_WIN = 0.5 - 0.5 * np.cos(2 * np.pi * np.arange(N) / N)   # 周期 Hann（和 torch.hann_window、kaldi-native-fbank 的 "hann" 一致）

def mel_db(x, frames=None, top_db=120.0):
    """x: 16k 一维 → [frames, 64] 的 mel 分贝谱（kaldi 的 snip_edges=false：帧以 160t+80 为中心，两头镜像）"""
    n = len(x)
    T = frames if frames is not None else (n + HOP // 2) // HOP
    idx = (HOP * np.arange(T) + HOP // 2 - N // 2)[:, None] + np.arange(N)[None, :]
    idx = np.where(idx < 0, -idx - 1, idx)
    idx = np.where(idx >= n, 2 * n - 1 - idx, idx)
    idx = np.clip(idx, 0, n - 1)
    fr = x[idx].astype(np.float64) * _WIN
    P = np.abs(np.fft.rfft(fr, axis=1)[:, :N // 2]) ** 2
    E = P @ _W.T
    db = 10 * np.log10(np.maximum(E, 1e-10))
    return np.maximum(db, db.max() - top_db).astype(np.float32)

if __name__ == '__main__':
    import soundfile as sf, kaldi_native_fbank as knf
    from scipy.signal import resample_poly
    x, sr = sf.read('/tmp/s2p-work/audio/en_22k.wav', dtype='float32', always_2d=True); x = x.mean(1)[22050 * 60:22050 * 70]
    a = resample(x); b = resample_poly(x, L, M).astype(np.float32)
    n = min(len(a), len(b)); e = a[:n] - b[:n]
    print('resample: len', len(a), len(b), ' SNR vs scipy %.1f dB' % (10 * np.log10(np.sum(b[:n] ** 2) / np.sum(e ** 2))))
    o = knf.FbankOptions(); o.mel_opts.num_bins = 64; o.mel_opts.low_freq = 0; o.mel_opts.high_freq = 8000
    o.frame_opts.dither = 0; o.frame_opts.remove_dc_offset = False; o.frame_opts.window_type = 'hann'; o.frame_opts.preemph_coeff = 0
    o.frame_opts.snip_edges = False; o.frame_opts.frame_length_ms = 32; o.frame_opts.frame_shift_ms = 10; o.use_log_fbank = False
    fb = knf.OnlineFbank(o); fb.accept_waveform(16000, a.tolist()); fb.input_finished()
    f = np.stack([fb.get_frame(i) for i in range(fb.num_frames_ready)])
    ref = 10 * np.log10(np.maximum(f, 1e-10)); ref = np.maximum(ref, ref.max() - 120)
    mine = mel_db(a)
    print('mel: shape', mine.shape, ref.shape, ' max abs diff %.4f dB, mean %.5f' % (np.abs(mine - ref).max(), np.abs(mine - ref).mean()))
