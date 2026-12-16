"""开发用：估计轨对参考轨的 SDR / SI-SDR（整曲和按 1 秒分块的中位数）。用法: python sdr.py ref.wav est.wav [est2.wav ...]"""
import sys, numpy as np, soundfile as sf

def load(p):
    x, sr = sf.read(p, dtype='float32', always_2d=True)
    return x, sr

def sdr(ref, est):
    num = np.sum(ref ** 2); den = np.sum((ref - est) ** 2)
    return 10 * np.log10((num + 1e-9) / (den + 1e-9))

def sisdr(ref, est):
    a = np.sum(ref * est) / (np.sum(ref ** 2) + 1e-9)
    t = a * ref
    return 10 * np.log10((np.sum(t ** 2) + 1e-9) / (np.sum((est - t) ** 2) + 1e-9))

ref, sr = load(sys.argv[1])
for p in sys.argv[2:]:
    est, sr2 = load(p)
    n = min(len(ref), len(est))
    r, e = ref[:n], est[:n]
    # 找整体延时（±4096 样点内），对齐后再算
    m = min(n, sr * 60)
    a = r[:m].mean(1); b = e[:m].mean(1)
    best, lag = -1e9, 0
    for L in range(-64, 65):
        if L >= 0: c = np.dot(a[L:], b[:m - L])
        else: c = np.dot(a[:m + L], b[-L:])
        if c > best: best, lag = c, L
    if lag > 0: r, e = r[lag:], e[:n - lag]
    elif lag < 0: r, e = r[:n + lag], e[-lag:]
    n = len(r)
    seg = sr
    vals = []
    for i in range(0, n - seg, seg):
        rr = r[i:i + seg]
        if np.mean(rr ** 2) < 1e-6: continue
        vals.append(sdr(rr, e[i:i + seg]))
    print(f'{p.split("/")[-1]:40s} lag {lag:+d}  SDR {sdr(r, e):6.2f}  SI-SDR {sisdr(r, e):6.2f}  seg-median {np.median(vals):6.2f} (n={len(vals)})')
