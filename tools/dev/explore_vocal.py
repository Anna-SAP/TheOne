"""开发用：用 librosa 的 pYIN 看一条人声轨的音高、活动、宽度，作为 JS 实现的对照基准。用法: python explore_vocal.py vocals.wav [out.npz]"""
import sys, numpy as np, soundfile as sf, librosa
x, sr = sf.read(sys.argv[1], dtype='float32', always_2d=True); m = x.mean(1)
f0, vflag, vprob = librosa.pyin(m, fmin=70, fmax=1200, sr=sr, frame_length=2048, hop_length=256, fill_na=np.nan)
t = np.arange(len(f0)) * 256 / sr
rms = librosa.feature.rms(y=m, frame_length=2048, hop_length=256)[0][:len(f0)]
db = 20 * np.log10(rms + 1e-9); ref = np.percentile(db[vflag], 90) if vflag.any() else db.max()
midi = 69 + 12 * np.log2(f0 / 440)
v = vflag & (db > ref - 35)
print('voiced share %.2f  level p90 %.1f dBFS' % (v.mean(), ref))
mv = midi[v]
names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']
nm = lambda k: names[int(round(k)) % 12] + str(int(round(k)) // 12 - 1)
for p in (1, 5, 25, 50, 75, 95, 99): print('p%d %.1f %s' % (p, np.percentile(mv, p), nm(np.percentile(mv, p))), end=' | ')
print()
# 按 10 秒的活动表
for s in range(0, int(t[-1]), 10):
    k = (t >= s) & (t < s + 10)
    if k.sum() == 0: continue
    vv = v[k]; mm = midi[k][vv]
    print('%3d-%3d voiced %.2f  median %s  lo %s hi %s  level %.1f' % (s, s + 10, vv.mean(), nm(np.median(mm)) if len(mm) else '-', nm(np.percentile(mm, 5)) if len(mm) else '-', nm(np.percentile(mm, 95)) if len(mm) else '-', db[k].max() - ref))
if x.shape[1] == 2:
    mid = (x[:, 0] + x[:, 1]) / 2; side = (x[:, 0] - x[:, 1]) / 2
    print('vocal stem side/mid overall %.1f dB' % (10 * np.log10((side ** 2).sum() / (mid ** 2).sum())))
if len(sys.argv) > 2: np.savez_compressed(sys.argv[2], t=t, f0=f0, v=v, db=db, vprob=vprob)
