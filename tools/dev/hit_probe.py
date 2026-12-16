"""探查：按小节内 16 分位置，看伴奏里“新出现的能量”落在哪些频段（鼓到底是什么质感）"""
import sys, json, numpy as np, soundfile as sf
mixp, vocp, legacy, t0, t1 = sys.argv[1], sys.argv[2], sys.argv[3], float(sys.argv[4]), float(sys.argv[5])
x, sr = sf.read(mixp, dtype='float32'); v, _ = sf.read(vocp, dtype='float32')
n = min(len(x), len(v)); acc = (x[:n] - v[:n]).mean(1)
d = json.load(open(legacy))['d']; bars = [b for b in d['bars'] if b['t0'] >= t0 and b['t1'] <= t1]
N, H = 1024, 256
win = np.hanning(N)
def spec(a, b):
    i0 = int(a * sr); k = max(1, int((b - a) * sr - N) // H + 1)
    idx = i0 + H * np.arange(k)[:, None] + np.arange(N)[None, :]
    idx = np.clip(idx, 0, len(acc) - 1)
    return np.abs(np.fft.rfft(acc[idx] * win, axis=1)) ** 2
edges = [0, 120, 300, 1000, 3000, 6000, 11025]; fr = np.fft.rfftfreq(N, 1 / sr)
prof = np.zeros((16, len(edges) - 1)); lvl = np.zeros((16, len(edges) - 1))
for b in bars:
    step = (b['t1'] - b['t0']) / 16
    S = spec(b['t0'] - 0.05, b['t1'] + 0.05); tt = b['t0'] - 0.05 + (np.arange(len(S)) * H + N / 2) / sr
    flux = np.maximum(0, S[1:] - S[:-1]); tf = tt[1:]
    for s in range(16):
        c = b['t0'] + s * step; m = np.abs(tf - c) <= 0.035
        if not m.any(): continue
        for e in range(len(edges) - 1):
            band = (fr >= edges[e]) & (fr < edges[e + 1])
            prof[s, e] += flux[m][:, band].sum(); lvl[s, e] += S[1:][m][:, band].mean(0).sum()
prof /= len(bars); tot = S.mean() 
print('bars', len(bars), ' onset energy by 16th position (dB rel. max), bands:', edges)
ref = prof.max()
for s in range(16):
    print('%2d %s' % (s, ' '.join('%6.1f' % (10 * np.log10(prof[s, e] / ref + 1e-9)) for e in range(len(edges) - 1))), '  total %.1f' % (10 * np.log10(prof[s].sum() / prof.sum(1).max())))
