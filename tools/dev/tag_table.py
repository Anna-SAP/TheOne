"""开发用：CED 标签器在若干选定类别上的逐窗概率表。用法: python tag_table.py <wav> [--win 10] [--hop 10] [--model int8|fp32]"""
import sys, argparse, csv, numpy as np, soundfile as sf, onnxruntime as ort
import kaldi_native_fbank as knf
from scipy.signal import resample_poly
ap = argparse.ArgumentParser(); ap.add_argument('wav'); ap.add_argument('--win', type=float, default=10); ap.add_argument('--hop', type=float, default=10); ap.add_argument('--model', default='int8')
ap.add_argument('--classes', default='Drum kit,Drum,Snare drum,Bass drum,Hi-hat,Cymbal,Drum machine,Bass guitar,Guitar,Acoustic guitar,Electric guitar,Piano,Electric piano,Keyboard (musical),Organ,Synthesizer,Violin, fiddle,Cello,Bowed string instrument,String section,Harp,Flute,Saxophone,Trumpet,Singing,Female singing,Male singing,Choir,Speech')
a = ap.parse_args()
D = '/tmp/s2p-work/models/tag/sherpa-onnx-ced-tiny-audio-tagging-2024-04-19/'
labels = [r['display_name'] for r in csv.DictReader(open(D + 'class_labels_indices.csv'))]
want = []
raw = a.classes.replace('Violin, fiddle', 'Violin; fiddle').split(',')
for c in raw:
    c = c.replace(';', ',')
    if c in labels: want.append(labels.index(c))
    else: print('no class', c)
x, sr = sf.read(a.wav, dtype='float32', always_2d=True); x = x.mean(1)
if sr != 16000: x = resample_poly(x, 16000, sr).astype(np.float32)
so = ort.SessionOptions(); so.intra_op_num_threads = 2
sess = ort.InferenceSession(D + ('model.int8.onnx' if a.model == 'int8' else 'model.onnx'), so, providers=['CPUExecutionProvider'])
def feats(w):
    o = knf.FbankOptions(); o.mel_opts.num_bins = 64; o.mel_opts.low_freq = 0; o.mel_opts.high_freq = 8000
    o.frame_opts.dither = 0; o.frame_opts.remove_dc_offset = False; o.frame_opts.window_type = 'hann'; o.frame_opts.preemph_coeff = 0
    o.frame_opts.snip_edges = False; o.frame_opts.frame_length_ms = 32; o.frame_opts.frame_shift_ms = 10; o.use_log_fbank = False
    fb = knf.OnlineFbank(o); fb.accept_waveform(16000, w.tolist()); fb.input_finished()
    f = np.stack([fb.get_frame(i) for i in range(fb.num_frames_ready)])
    db = 10 * np.log10(np.maximum(f, 1e-10)); db = np.maximum(db, db.max() - 120)
    return db.astype(np.float32)
W, H = int(a.win * 16000), int(a.hop * 16000)
short = [labels[i][:6] for i in want]
print('  time   ' + ' '.join('%6s' % s for s in short))
for s in range(0, max(1, len(x) - W // 2), H):
    seg = x[s:s + W]
    if len(seg) < 16000: break
    p = sess.run(None, {'feats': feats(seg).T[None]})[0][0]
    print('%4d-%-4d' % (s / 16000, (s + len(seg)) / 16000) + ' '.join(('%6.2f' % p[i]) if p[i] >= 0.03 else '     .' for i in want))
