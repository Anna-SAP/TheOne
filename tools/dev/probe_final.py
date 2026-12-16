"""训练最终的乐器探针并存成 JSON：输入是标签器的 192 维 embed（伴奏轨与整曲两种条件一起训练），输出 20 类。
在官方 test 上给出每类的 AP、AUC，以及“精确率达到 0.9 / 0.75 时的阈值与召回”。
用法: python probe_final.py <out.json>"""
import sys, json, numpy as np
sys.path.insert(0, '/tmp/s2p-work/scripts')
from probe_train import load, fit_lr, ap, CLASSES
tr, te = load('train'), load('test')
def auc(y, s):
    o = np.argsort(s); r = np.empty(len(s)); r[o] = np.arange(1, len(s) + 1)
    p, n = y.sum(), len(y) - y.sum()
    return float((r[y > 0].sum() - p * (p + 1) / 2) / max(1, p * n))
def thr_at(y, s, target):
    """分数从高到低扫：精确率仍 ≥ target 的最低阈值（样本数 ≥ 10 才算），返回 (阈值, 召回)"""
    o = np.argsort(-s); ys = y[o]; tp = np.cumsum(ys); prec = tp / (np.arange(len(ys)) + 1)
    ok = np.where((prec >= target) & (np.arange(len(ys)) >= 9))[0]
    if not len(ok): return None, 0.0
    k = ok[-1]
    return float(s[o][k]), float(tp[k] / max(1, ys.sum()))
E = lambda d, k: d['embed'][:, k]
Xtr = np.concatenate([E(tr, 1), E(tr, 0)]); mu, sd = Xtr.mean(0), Xtr.std(0) + 1e-6
out = dict(classes=CLASSES, dim=192, W=[], b=[], report={}, n_train=int(len(tr['Y'])), n_test=int(len(te['Y'])))
print('train clips', len(tr['Y']), 'test clips', len(te['Y']))
print('%-18s %5s %5s %5s %5s | %-22s | %-22s' % ('class', 'pos', 'n', 'AP', 'AUC', 'P>=0.90: thr / recall', 'P>=0.75: thr / recall'))
for c, name in enumerate(CLASSES):
    m = tr['mask'][:, c] > 0; y = (tr['Y'][m, c] >= 0.5).astype(np.float64)
    X = np.concatenate([E(tr, 1)[m], E(tr, 0)[m]]); yy = np.concatenate([y, y])
    w, b = fit_lr(((X - mu) / sd).astype(np.float64), yy, np.ones(len(yy)), l2=6.0)
    w_raw = w / sd; b_raw = b - (w * mu / sd).sum()          # 把标准化折进权重
    mt = te['mask'][:, c] > 0; yt = (te['Y'][mt, c] >= 0.5).astype(np.float64)
    s = E(te, 1)[mt] @ w_raw + b_raw                         # 伴奏轨条件下评测（产品里就是这么用的）
    s_mix = E(te, 0)[mt] @ w_raw + b_raw
    t90, r90 = thr_at(yt, s, 0.90); t75, r75 = thr_at(yt, s, 0.75)
    neg = np.sort(s[yt < 0.5]); pos = s[yt > 0.5]
    f05 = float(np.quantile(neg, 0.95)); f15 = float(np.quantile(neg, 0.85)); f02 = float(np.quantile(neg, 0.98))
    rec = lambda t: float((pos > t).mean())
    out['W'].append([float('%.5g' % v) for v in w_raw]); out['b'].append(float('%.5g' % b_raw))
    out['report'][name] = dict(pos=int(yt.sum()), n=int(len(yt)), ap=ap(yt, s), auc=auc(yt, s), ap_mix=ap(yt, s_mix), auc_mix=auc(yt, s_mix), t90=t90, r90=r90, t75=t75, r75=r75,
                                 f02=f02, f05=f05, f15=f15, rec02=rec(f02), rec05=rec(f05), rec15=rec(f15), neg=int(len(neg)))
    f = lambda t, r: ('%.2f / %.2f' % (t, r)) if t is not None else '   —'
    print('%-18s %5d %5d %5.2f %5.2f | FPR2%%: thr %5.2f rec %.2f | FPR5%%: thr %5.2f rec %.2f | FPR15%%: thr %5.2f rec %.2f  (mix AUC %.2f)' % (name, yt.sum(), len(yt), ap(yt, s), auc(yt, s), f02, rec(f02), f05, rec(f05), f15, rec(f15), auc(yt, s_mix)))
print('mAP accomp %.3f  mix %.3f   mean AUC accomp %.3f' % (np.mean([v['ap'] for v in out['report'].values()]), np.mean([v['ap_mix'] for v in out['report'].values()]), np.mean([v['auc'] for v in out['report'].values()])))
json.dump(out, open(sys.argv[1], 'w'))
