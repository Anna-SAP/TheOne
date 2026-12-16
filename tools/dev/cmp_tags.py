"""比对浏览器端标签器输出与 Python 参考（同一段混音窗口）"""
import sys, json, numpy as np, soundfile as sf
sys.path.insert(0, '/tmp/s2p-work/scripts')
import pipeline, feats
tags = json.load(open(sys.argv[1]))
x, sr = sf.read(sys.argv[2], dtype='float32'); assert sr == 22050
mono = x.mean(1) if x.ndim > 1 else x
M = pipeline.Models(threads=2)
worst = 0
for w in tags['mix'][:8] + tags['mix'][-2:]:
    a = int(round(w['t'] * 22050)); seg = mono[a:a + 220500]
    if len(seg) < 220500: seg = np.concatenate([seg, np.zeros(220500 - len(seg), np.float32)])
    y = feats.resample(seg)[:160000]
    if len(y) < 160000: y = np.concatenate([y, np.zeros(160000 - len(y), np.float32)])
    f = feats.mel_db(y, frames=1000).T[None]
    l, e = M.tag.run(None, {'feats': f})
    d = np.abs(l[0] - np.array(w['logits'])).max(); de = np.abs(e[0] - np.array(w['embed'])).max()
    worst = max(worst, d)
    print('t=%6.1f  max|dlogit|=%.4f  max|dembed|=%.4f  top=%d/%d' % (w['t'], d, de, int(np.argmax(l[0])), int(np.argmax(w['logits']))))
print('worst', worst)
