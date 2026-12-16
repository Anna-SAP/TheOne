#!/usr/bin/env python3
"""训练 Song2Prompt 的“乐器探针”：声音类别模型（CED-tiny）192 维向量上的 20 个线性分类器。
只在重新训练时才需要跑，页面本身不依赖 Python。

两步：

  1) 提特征：把 OpenMIC-2018 的每条 10 秒片段过一遍“和浏览器里一样的流程”
     （22.05 kHz → 人声/伴奏分离 → 整曲、伴奏、人声三条各过一次声音类别模型），存下 logits 和 embed。

       python tools/train_probe.py extract --parquet <shard_train_0.parquet> --build <build 目录> --out feat_train.npz
       python tools/train_probe.py extract --parquet <shard_test_0.parquet>  --build <build 目录> --out feat_test.npz

     <build 目录> 是 tools/build_models.py 的输出目录（里面有 spleeter-vocals-q8-check/ 和 ced-tiny-q8-check/，
     即量化后再还原的权重，和页面里实际跑的数值一致）。parquet 用的是 Hugging Face 上 CPJKU/openmic 的镜像
     （每行：filename、mp3_bytes、true[20]、mask[20]，官方的 train / test 划分）。可加 --worker i --workers n 分片并行，
     中断后重跑会接着算。解码用 ffmpeg。

  2) 训练并出报告：

       python tools/train_probe.py train --train feat_train*.npz --test feat_test*.npz \
           --labels <class_labels_indices.csv> --out probe.json
       python tools/build_tagdata.py probe.json <class_labels_indices.csv> js/tagdata.js

     每一类一个 L2 正则的逻辑回归，输入是伴奏轨和整曲两种条件下的 embed（一起训练）。在官方测试划分上、
     按产品里的用法（伴奏轨条件）报 AP / AUC，并在测试集的反例上定四条线：误报率 0.5% / 2% / 5% / 15% 对应的分数。
     另外统计“模型自带的同类 AudioSet 类别概率”在正例里的分布（head 一栏）：下游用它判断一个时间窗里
     探针过线、但模型自己的同类概率低得不像真有这件乐器的情况。

依赖: numpy scipy onnxruntime pyarrow（提特征）；numpy scipy（训练）
数据: OpenMIC-2018，Humphrey, Durand, McFee, "OpenMIC-2018: An Open Dataset for Multiple Instrument Recognition", ISMIR 2018，CC BY 4.0
"""
import argparse
import csv
import glob
import json
import os
import subprocess
import sys
import time

import numpy as np

CLASSES = ['accordion', 'banjo', 'bass', 'cello', 'clarinet', 'cymbals', 'drums', 'flute', 'guitar', 'mallet_percussion',
           'mandolin', 'organ', 'piano', 'saxophone', 'synthesizer', 'trombone', 'trumpet', 'ukulele', 'violin', 'voice']

# 每一类乐器对应的 AudioSet 类别（模型自带的分类头）。同类里取概率最大的那个。
FAMILY = {
    'accordion': ['Accordion'], 'banjo': ['Banjo'], 'bass': ['Bass guitar', 'Double bass'],
    'cello': ['Cello', 'Bowed string instrument', 'String section', 'Double bass'],
    'clarinet': ['Clarinet'], 'cymbals': ['Cymbal', 'Hi-hat'],
    'drums': ['Drum kit', 'Drum', 'Snare drum', 'Bass drum', 'Drum machine', 'Rimshot', 'Drum roll'],
    'flute': ['Flute'],
    'guitar': ['Guitar', 'Acoustic guitar', 'Electric guitar', 'Plucked string instrument', 'Steel guitar, slide guitar', 'Strum'],
    'mallet_percussion': ['Mallet percussion', 'Marimba, xylophone', 'Glockenspiel', 'Vibraphone', 'Steelpan'],
    'mandolin': ['Mandolin'], 'organ': ['Organ', 'Electronic organ', 'Hammond organ'],
    'piano': ['Piano', 'Electric piano', 'Keyboard (musical)'], 'saxophone': ['Saxophone'], 'synthesizer': ['Synthesizer', 'Sampler'],
    'trombone': ['Trombone', 'Brass instrument'], 'trumpet': ['Trumpet', 'Brass instrument'], 'ukulele': ['Ukulele'],
    'violin': ['Violin, fiddle', 'Bowed string instrument', 'String section'], 'voice': ['Singing', 'Vocal music', 'Speech'],
}

# ---------------------------------------------------------------------------------------------------------------
# 1. 和浏览器端逐步对应的流程（js/sepcore.js、js/tagcore.js 的 numpy 版）
# ---------------------------------------------------------------------------------------------------------------

SR, N, HOP, BINS, FRAMES, SCALE = 22050, 2048, 512, 1024, 512, 2.0
MARGIN = 32
STEP = FRAMES - 2 * MARGIN
SPAN = (FRAMES - 1) * HOP + N
KEEP = STEP * HOP
KEEP_FROM = (MARGIN + 2) * HOP
WIN = (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(N) / N)).astype(np.float64)
STAT_LO, STAT_HI = round(100 / (SR / N)), round(8000 / (SR / N))


def decode(mp3_bytes):
    """任意格式的字节 → [2, n] float32（22.05 kHz）"""
    p = subprocess.run(['ffmpeg', '-v', 'error', '-i', 'pipe:0', '-f', 'f32le', '-ac', '2', '-ar', str(SR), 'pipe:1'],
                       input=bytes(mp3_bytes), capture_output=True, check=False)
    return np.frombuffer(p.stdout, np.float32).reshape(-1, 2).T.copy()


def separate(x, sess):
    """x [2, n] → 人声 [2, n]，以及逐帧的能量统计（整曲、人声、掩码拿不准的部分）"""
    n = x.shape[1]
    voc = np.zeros_like(x)
    nfr = int(np.ceil(n / HOP))
    fm, fv, fa = np.zeros(nfr), np.zeros(nfr), np.zeros(nfr)
    idx = np.arange(N)[None, :] + HOP * np.arange(FRAMES)[:, None]
    at = 0
    while at < n:
        out_len = min(KEEP, n - at)
        r0 = at - KEEP_FROM
        span = np.zeros((2, SPAN), np.float32)
        a, b = max(0, r0), min(n, r0 + SPAN)
        if b > a:
            span[:, a - r0:b - r0] = x[:, a:b]
        S = np.fft.rfft(span[:, idx] * WIN, axis=2)
        mag = (np.abs(S[:, :, :BINS]) * SCALE).astype(np.float32)
        mask = np.clip(np.nan_to_num(sess.run(None, {'x': mag[None]})[0][0]), 0, 1)
        first, k = KEEP_FROM // HOP, int(np.ceil(out_len / HOP))
        e = np.abs(S[:, first:first + k, STAT_LO:STAT_HI]) ** 2
        mm = mask[:, first:first + k, STAT_LO:STAT_HI]
        f0 = at // HOP
        fm[f0:f0 + k] = e.sum((0, 2))
        fv[f0:f0 + k] = (e * mm * mm).sum((0, 2))
        fa[f0:f0 + k] = (e * ((mm > 0.25) & (mm < 0.75))).sum((0, 2))
        V = np.zeros_like(S)
        V[:, :, :BINS] = S[:, :, :BINS] * mask
        fr = np.fft.irfft(V, n=N, axis=2) * WIN
        y = np.zeros((2, SPAN))
        for t in range(FRAMES):
            y[:, t * HOP:t * HOP + N] += fr[:, t]
        voc[:, at:at + out_len] = (y * 2 / 3)[:, KEEP_FROM:KEEP_FROM + out_len]
        at += KEEP
    return voc, {'mix': fm, 'voc': fv, 'amb': fa}


RS_L, RS_M, RS_ZEROS, RS_ROLLOFF, RS_BETA = 320, 441, 24, 0.94, 8.6   # 16000 / 22050 = 320 / 441


def _resampler():
    half = RS_ZEROS * RS_M
    n = np.arange(-half, half + 1, dtype=np.float64)
    fc = RS_ROLLOFF / RS_M
    return fc * np.sinc(fc * n) * np.kaiser(2 * half + 1, RS_BETA) * RS_L, half


_RS_H, _RS_HALF = _resampler()


def resample16k(x):
    """22.05 kHz 一维 → 16 kHz（和 js/tagcore.js 用同一个 Kaiser 窗多相滤波器）"""
    n_out = int(np.floor(len(x) * RS_L / RS_M))
    taps = (2 * _RS_HALF) // RS_L + 2
    out = np.zeros(n_out, np.float64)
    u = np.arange(n_out) * RS_M
    j0 = np.ceil((u - _RS_HALF) / RS_L).astype(np.int64)
    for t in range(taps):
        j = j0 + t
        idx = u - j * RS_L + _RS_HALF
        ok = (idx >= 0) & (idx <= 2 * _RS_HALF) & (j >= 0) & (j < len(x))
        out[ok] += x[j[ok]] * _RS_H[idx[ok]]
    return out.astype(np.float32)


MEL_N, MEL_HOP, MEL_BINS, MEL_FMAX, MEL_SR = 512, 160, 64, 8000.0, 16000


def _mel_bank():
    mel = lambda f: 1127.0 * np.log(1.0 + f / 700.0)
    nb = MEL_N // 2
    lo, hi = mel(0.0), mel(MEL_FMAX)
    d = (hi - lo) / (MEL_BINS + 1)
    m = mel(np.arange(nb) * MEL_SR / MEL_N)
    W = np.zeros((MEL_BINS, nb), np.float64)
    for b in range(MEL_BINS):
        l, c, r = lo + b * d, lo + (b + 1) * d, lo + (b + 2) * d
        up, dn = (m > l) & (m <= c), (m > c) & (m < r)
        W[b, up] = (m[up] - l) / (c - l)
        W[b, dn] = (r - m[dn]) / (r - c)
    return W


_MEL_W = _mel_bank()
_MEL_WIN = 0.5 - 0.5 * np.cos(2 * np.pi * np.arange(MEL_N) / MEL_N)


def mel_db(x, frames, top_db=120.0):
    """16 kHz 一维 → [frames, 64] 的 mel 分贝谱（kaldi 的 snip_edges=false：两头镜像）"""
    n = len(x)
    idx = (MEL_HOP * np.arange(frames) + MEL_HOP // 2 - MEL_N // 2)[:, None] + np.arange(MEL_N)[None, :]
    idx = np.where(idx < 0, -idx - 1, idx)
    idx = np.where(idx >= n, 2 * n - 1 - idx, idx)
    idx = np.clip(idx, 0, n - 1)
    P = np.abs(np.fft.rfft(x[idx].astype(np.float64) * _MEL_WIN, axis=1)[:, :MEL_N // 2]) ** 2
    db = 10 * np.log10(np.maximum(P @ _MEL_W.T, 1e-10))
    return np.maximum(db, db.max() - top_db).astype(np.float32)


def tag(mono22, sess, win=10.0):
    """22.05 kHz 单声道的一个 10 秒片段 → (logits [527], embed [192])"""
    x = resample16k(mono22.astype(np.float32))
    W = int(win * 16000)
    seg = x[:W] if len(x) >= W else np.concatenate([x, np.zeros(W - len(x), np.float32)])
    logits, embed = sess.run(None, {'feats': mel_db(seg, frames=1000).T[None]})
    return logits[0], embed[0]


def cmd_extract(a):
    import onnxruntime as ort
    import pyarrow.parquet as pq

    def session(path):
        so = ort.SessionOptions()
        so.intra_op_num_threads = 1
        so.inter_op_num_threads = 1
        return ort.InferenceSession(path, so, providers=['CPUExecutionProvider'])

    sep = session(os.path.join(a.build, 'spleeter-vocals-q8-check', 'graph.onnx'))
    ced = session(os.path.join(a.build, 'ced-tiny-q8-check', 'graph.onnx'))
    pf = pq.ParquetFile(a.parquet)
    names, Y, MASK, LG, EM, ST = [], [], [], [], [], []

    def save():
        np.savez_compressed(a.out, names=np.array(names), Y=np.array(Y, np.float32), mask=np.array(MASK, np.int8),
                            logits=np.array(LG, np.float16), embed=np.array(EM, np.float16), stats=np.array(ST, np.float32))

    seen = set()
    if os.path.exists(a.out):                       # 续跑：已经算过的片段直接跳过
        z = np.load(a.out, allow_pickle=False)
        names = [str(v) for v in z['names']]
        Y, MASK, LG, EM, ST = list(z['Y']), list(z['mask']), list(z['logits']), list(z['embed']), list(z['stats'])
        seen = set(names)
        print('resume from %d clips' % len(names), flush=True)
    i, done, t0 = -1, len(names), time.time()
    base = done
    for batch in pf.iter_batches(batch_size=16):
        for r in batch.to_pylist():
            i += 1
            if i % a.workers != a.worker or r['filename'] in seen:
                continue
            if done >= a.limit:
                break
            try:
                x = decode(r['mp3_bytes'])
                n = 10 * SR
                x = x[:, :n] if x.shape[1] >= n else np.concatenate([x, np.zeros((2, n - x.shape[1]), np.float32)], 1)
                voc, fr = separate(x, sep)
                lg, em = [], []
                for sig in (x.mean(0), (x - voc).mean(0), voc.mean(0)):      # 条件 0 = 整曲，1 = 伴奏轨，2 = 人声轨
                    l, e = tag(sig, ced)
                    lg.append(l)
                    em.append(e)
                sm = fr['mix'].sum() + 1e-12
                vf = fr['voc'] / (fr['mix'] + 1e-12)
                st = [fr['voc'].sum() / sm, fr['amb'].sum() / sm,
                      10 * np.log10((voc ** 2).mean() / ((x ** 2).mean() + 1e-12) + 1e-12), float((vf > 0.25).mean())]
            except Exception as e:                   # 个别片段解码失败就跳过
                print('fail', r['filename'], e, flush=True)
                continue
            names.append(r['filename'])
            Y.append(r['true'])
            MASK.append(r['mask'])
            LG.append(lg)
            EM.append(em)
            ST.append(st)
            done += 1
            if done % 200 == 0:
                save()
                print('%d clips, %.2f s/clip' % (done, (time.time() - t0) / max(1, done - base)), flush=True)
        if done >= a.limit:
            break
    save()
    print('finished %d clips -> %s' % (done, a.out), flush=True)


# ---------------------------------------------------------------------------------------------------------------
# 2. 训练与报告
# ---------------------------------------------------------------------------------------------------------------

def load(patterns):
    files = sorted(f for p in patterns for f in glob.glob(p))
    assert files, 'no feature files match %r' % (patterns,)
    parts = [np.load(f, allow_pickle=False) for f in files]
    return {k: np.concatenate([p[k] for p in parts]) for k in ('Y', 'mask', 'logits', 'embed')}


def fit_lr(X, y, l2):
    from scipy.optimize import minimize
    n, d = X.shape

    def f(p):
        q = 1 / (1 + np.exp(-(X @ p[:d] + p[d])))
        loss = -(y * np.log(q + 1e-9) + (1 - y) * np.log(1 - q + 1e-9)).mean() + 0.5 * l2 * (p[:d] ** 2).sum() / n
        g = (q - y) / n
        return loss, np.concatenate([X.T @ g + l2 * p[:d] / n, [g.sum()]])

    r = minimize(f, np.zeros(d + 1), jac=True, method='L-BFGS-B', options=dict(maxiter=300))
    return r.x[:d], r.x[d]


def average_precision(y, s):
    o = np.argsort(-s)
    y = y[o]
    prec = np.cumsum(y) / (np.arange(len(y)) + 1)
    return float((prec * y).sum() / max(1, y.sum()))


def roc_auc(y, s):
    o = np.argsort(s)
    r = np.empty(len(s))
    r[o] = np.arange(1, len(s) + 1)
    p, n = y.sum(), len(y) - y.sum()
    return float((r[y > 0].sum() - p * (p + 1) / 2) / max(1, p * n))


def cmd_train(a):
    tr, te = load(a.train), load(a.test)
    labels = [r['display_name'] for r in csv.DictReader(open(a.labels, encoding='utf-8'))]
    assert len(labels) == 527, len(labels)
    E = lambda d, k: d['embed'][:, k].astype(np.float64)                     # k: 0 = 整曲，1 = 伴奏轨
    sig = lambda v: 1 / (1 + np.exp(-v.astype(np.float64)))
    Xall = np.concatenate([E(tr, 1), E(tr, 0)])
    mu, sd = Xall.mean(0), Xall.std(0) + 1e-6
    out = dict(classes=CLASSES, dim=192, W=[], b=[], report={}, n_train=int(len(tr['Y'])), n_test=int(len(te['Y'])))
    print('train clips %d, test clips %d' % (len(tr['Y']), len(te['Y'])))
    print('%-18s %5s %5s %5s %5s | recall at FPR 0.5%% / 2%% / 5%% / 15%% | head family: 10th pct of positives, 95th pct of negatives' % ('class', 'pos', 'n', 'AP', 'AUC'))
    for c, name in enumerate(CLASSES):
        m = tr['mask'][:, c] > 0
        y = (tr['Y'][m, c] >= 0.5).astype(np.float64)
        X = np.concatenate([E(tr, 1)[m], E(tr, 0)[m]])
        w, b = fit_lr((X - mu) / sd, np.concatenate([y, y]), l2=6.0)
        w_raw = w / sd                                                       # 把标准化折进权重
        b_raw = b - (w * mu / sd).sum()
        mt = te['mask'][:, c] > 0
        yt = (te['Y'][mt, c] >= 0.5).astype(np.float64)
        s = E(te, 1)[mt] @ w_raw + b_raw                                     # 伴奏轨条件下评测（产品里就是这么用的）
        s_mix = E(te, 0)[mt] @ w_raw + b_raw
        neg, pos = s[yt < 0.5], s[yt > 0.5]
        f005, f02, f05, f15 = (float(np.quantile(neg, q)) for q in (0.995, 0.98, 0.95, 0.85))
        rec = lambda t: float((pos > t).mean())
        # 模型自带的同类概率（伴奏轨条件，训练 + 测试的全部有标注片段）：正例的 5% / 10% 分位，反例的 95% 分位
        idx = [labels.index(n) for n in FAMILY[name]]
        hd = np.concatenate([sig(tr['logits'][:, 1][m][:, idx]).max(1), sig(te['logits'][:, 1][mt][:, idx]).max(1)])
        yy = np.concatenate([y, yt]) > 0.5
        head = dict(family=FAMILY[name], p05=float(np.quantile(hd[yy], 0.05)), p10=float(np.quantile(hd[yy], 0.10)),
                    median=float(np.quantile(hd[yy], 0.5)), neg95=float(np.quantile(hd[~yy], 0.95)), auc=roc_auc(yt, sig(te['logits'][:, 1][mt][:, idx]).max(1)))
        out['W'].append([float('%.5g' % v) for v in w_raw])
        out['b'].append(float('%.5g' % b_raw))
        out['report'][name] = dict(pos=int(yt.sum()), n=int(len(yt)), ap=average_precision(yt, s), auc=roc_auc(yt, s),
                                   ap_mix=average_precision(yt, s_mix), auc_mix=roc_auc(yt, s_mix),
                                   f005=f005, f02=f02, f05=f05, f15=f15, rec005=rec(f005), rec02=rec(f02), rec05=rec(f05), rec15=rec(f15), neg=int(len(neg)), head=head)
        print('%-18s %5d %5d %5.2f %5.2f | %.2f / %.2f / %.2f / %.2f | %.3f  %.3f  (head AUC %.2f)' % (
            name, yt.sum(), len(yt), out['report'][name]['ap'], out['report'][name]['auc'], rec(f005), rec(f02), rec(f05), rec(f15), head['p10'], head['neg95'], head['auc']))
    R = out['report'].values()
    print('mAP: accompaniment %.3f, full mix %.3f; mean AUC (accompaniment) %.3f' % (
        np.mean([v['ap'] for v in R]), np.mean([v['ap_mix'] for v in R]), np.mean([v['auc'] for v in R])))
    json.dump(out, open(a.out, 'w'))
    print('wrote', a.out)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd', required=True)
    e = sub.add_parser('extract')
    e.add_argument('--parquet', required=True)
    e.add_argument('--build', required=True)
    e.add_argument('--out', required=True)
    e.add_argument('--worker', type=int, default=0)
    e.add_argument('--workers', type=int, default=1)
    e.add_argument('--limit', type=int, default=10 ** 9)
    t = sub.add_parser('train')
    t.add_argument('--train', nargs='+', required=True)
    t.add_argument('--test', nargs='+', required=True)
    t.add_argument('--labels', required=True)
    t.add_argument('--out', required=True)
    a = ap.parse_args()
    (cmd_extract if a.cmd == 'extract' else cmd_train)(a)


if __name__ == '__main__':
    sys.exit(main())
