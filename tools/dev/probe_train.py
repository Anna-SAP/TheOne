"""OpenMIC-2018 线性探针：标签器输出 → 20 类乐器。按官方 train/test 划分评测。
用法: python probe_train.py [--save out.json]"""
import sys, glob, json, numpy as np
from scipy.optimize import minimize
D = '/tmp/s2p-work/data/openmic/'
CLASSES = ['accordion', 'banjo', 'bass', 'cello', 'clarinet', 'cymbals', 'drums', 'flute', 'guitar', 'mallet_percussion', 'mandolin', 'organ', 'piano', 'saxophone', 'synthesizer', 'trombone', 'trumpet', 'ukulele', 'violin', 'voice']
def load(split):
    parts = [np.load(f) for f in sorted(glob.glob(D + f'feat_{split}_*.npz'))]
    cat = lambda k: np.concatenate([p[k] for p in parts]).astype(np.float32) if k != 'names' else np.concatenate([p[k] for p in parts])
    return dict(Y=cat('Y'), mask=cat('mask'), logits=cat('logits'), embed=cat('embed'), stats=cat('stats'), names=cat('names'))
def ap(y, s):
    o = np.argsort(-s); y = y[o]; tp = np.cumsum(y); prec = tp / (np.arange(len(y)) + 1)
    return float((prec * y).sum() / max(1, y.sum()))
def fit_lr(X, y, w8, l2=1.0):
    n, d = X.shape
    def f(p):
        z = X @ p[:d] + p[d]; q = 1 / (1 + np.exp(-z))
        loss = -(w8 * (y * np.log(q + 1e-9) + (1 - y) * np.log(1 - q + 1e-9))).sum() / w8.sum() + 0.5 * l2 * (p[:d] ** 2).sum() / n
        g = w8 * (q - y) / w8.sum()
        return loss, np.concatenate([X.T @ g + l2 * p[:d] / n, [g.sum()]])
    r = minimize(f, np.zeros(d + 1), jac=True, method='L-BFGS-B', options=dict(maxiter=300))
    return r.x[:d], r.x[d]
def feats(d, cond, kind):
    k = {'mix': 0, 'accomp': 1, 'vocals': 2}[cond]
    if kind == 'embed': return d['embed'][:, k]
    if kind == 'logits': return d['logits'][:, k]
    return np.concatenate([d['embed'][:, k], d['logits'][:, k] / 4], 1)
if __name__ == '__main__':
    tr, te = load('train'), load('test')
    print('train', len(tr['Y']), 'test', len(te['Y']))
    res = {}
    for cond, kind in [('mix', 'embed'), ('accomp', 'embed'), ('accomp', 'both'), ('vocals', 'embed')]:
        Xtr, Xte = feats(tr, cond, kind), feats(te, cond, kind)
        mu, sd = Xtr.mean(0), Xtr.std(0) + 1e-6
        Xtr, Xte = (Xtr - mu) / sd, (Xte - mu) / sd
        aps = []
        for c, name in enumerate(CLASSES):
            mtr, mte = tr['mask'][:, c] > 0, te['mask'][:, c] > 0
            ytr, yte = (tr['Y'][mtr, c] >= 0.5).astype(np.float64), (te['Y'][mte, c] >= 0.5).astype(np.float64)
            if ytr.sum() < 5 or yte.sum() < 5: aps.append(np.nan); continue
            w, b = fit_lr(Xtr[mtr].astype(np.float64), ytr, np.ones(len(ytr)), l2=3.0)
            s = Xte[mte] @ w + b
            aps.append(ap(yte, s))
            res[(cond, kind, name)] = (aps[-1], int(yte.sum()), int(len(yte)))
        print('%-7s %-6s mAP %.3f | ' % (cond, kind, np.nanmean(aps)) + ' '.join('%s %.2f' % (n[:5], a) for n, a in zip(CLASSES, aps)))
