"""开发用：把 JS 的逐帧音高和 librosa pYIN 的结果比。用法: python cmp_pitch.py track.json ref.npz"""
import sys, json, numpy as np
j = json.load(open(sys.argv[1])); d = np.load(sys.argv[2])
m = np.array([np.nan if v is None else v for v in j['midi']], float); act = np.array(j['active'], bool)
f0 = d['f0']; v = d['v']; n = min(len(m), len(f0)); m, act, f0, v = m[:n], act[:n], f0[:n], v[:n]
ref = 69 + 12 * np.log2(f0 / 440)
both = act & v
print('frames %d  ref voiced %.3f  js active %.3f  both %.3f' % (n, v.mean(), act.mean(), both.mean()))
print('voicing recall (js active | ref voiced) %.3f   false alarm (js active | ref unvoiced) %.3f' % (act[v].mean(), act[~v].mean()))
dd = np.abs(m[both] - ref[both])
print('pitch within 50 cents %.3f  within 20 cents %.3f  octave errors %.3f' % ((dd < 0.5).mean(), (dd < 0.2).mean(), ((np.abs(dd - 12) < 0.5) | (np.abs(dd - 24) < 0.5)).mean()))
