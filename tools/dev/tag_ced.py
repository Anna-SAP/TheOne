"""开发用：CED-tiny（AudioSet 标签器）在一条 22.05k WAV 上逐窗打标签。
用法: python tag_ced.py <wav> [--win 10] [--hop 10] [--model int8|fp32] [--top 12] [--min 0.08]
"""
import sys, argparse, time, csv, numpy as np, soundfile as sf, onnxruntime as ort
import kaldi_native_fbank as knf
from scipy.signal import resample_poly
ap = argparse.ArgumentParser(); ap.add_argument('wav'); ap.add_argument('--win', type=float, default=10); ap.add_argument('--hop', type=float, default=10)
ap.add_argument('--model', default='int8'); ap.add_argument('--top', type=int, default=12); ap.add_argument('--min', type=float, default=0.08); ap.add_argument('--summary', action='store_true'); ap.add_argument('--io', action='store_true')
a = ap.parse_args()
D = '/tmp/s2p-work/models/tag/sherpa-onnx-ced-tiny-audio-tagging-2024-04-19/'
labels = [r['display_name'] for r in csv.DictReader(open(D + 'class_labels_indices.csv'))]
x, sr = sf.read(a.wav, dtype='float32', always_2d=True); x = x.mean(1)
if sr != 16000: x = resample_poly(x, 16000, sr).astype(np.float32)
so = ort.SessionOptions(); so.intra_op_num_threads = 1
sess = ort.InferenceSession(D + ('model.int8.onnx' if a.model == 'int8' else 'model.onnx'), so, providers=['CPUExecutionProvider'])
inp = sess.get_inputs()[0]
if '--io' in sys.argv: print(inp.name, inp.shape, [(o.name, o.shape) for o in sess.get_outputs()])
def feats(w):
    o = knf.FbankOptions(); o.mel_opts.num_bins = 64; o.mel_opts.low_freq = 0; o.mel_opts.high_freq = 8000
    o.frame_opts.dither = 0; o.frame_opts.remove_dc_offset = False; o.frame_opts.window_type = 'hann'; o.frame_opts.preemph_coeff = 0
    o.frame_opts.snip_edges = False; o.frame_opts.frame_length_ms = 32; o.frame_opts.frame_shift_ms = 10; o.use_log_fbank = False
    fb = knf.OnlineFbank(o); fb.accept_waveform(16000, w.tolist()); fb.input_finished()
    f = np.stack([fb.get_frame(i) for i in range(fb.num_frames_ready)])
    db = 10 * np.log10(np.maximum(f, 1e-10)); db = np.maximum(db, db.max() - 120)
    return db.astype(np.float32)
W, H = int(a.win * 16000), int(a.hop * 16000)
allp = []; t0 = time.time(); n = 0
for s in range(0, max(1, len(x) - W // 2), H):
    seg = x[s:s + W]
    if len(seg) < 16000: break
    f = feats(seg).T[None]
    p = sess.run(None, {inp.name: f})[0][0]; n += 1
    allp.append(p)
    if not a.summary:
        idx = np.argsort(-p)[:a.top]
        print('%5.1f-%5.1f  ' % (s / 16000, (s + len(seg)) / 16000) + ', '.join('%s %.2f' % (labels[i], p[i]) for i in idx if p[i] >= a.min))
P = np.stack(allp)
print('--- %d windows, %.2fs per window inference+features' % (n, (time.time() - t0) / n))
m = P.mean(0); mx = P.max(0)
idx = np.argsort(-m)[:40]
print('mean/max top:', ', '.join('%s %.2f/%.2f' % (labels[i], m[i], mx[i]) for i in idx if mx[i] >= 0.1))
