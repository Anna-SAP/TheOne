import json, numpy as np
from scipy.stats import spearmanr
rows = [json.loads(l) for l in open('/tmp/s2p-work/out/calib_voice.jsonl')]
keep = [r for r in rows if r['true']['activity']['sung'] >= 8]
names = sorted(set(r['meta']['name'].rsplit(' #', 1)[0] for r in keep)); print(len(names), 'tracks')
print('range.lo / p5 outliers (|d|>3):')
for r in keep:
    t, e = r['true']['range'], r['est']['range']
    if abs(t['lo'] - e['lo']) > 3 or abs(t['hi'] - e['hi']) > 2 or abs(t['median'] - e['median']) > 2:
        print('  %s %-38s sdr %5.1f amb %.2f voc %.2f | lo %5.1f→%5.1f p5 %5.1f→%5.1f med %5.1f→%5.1f p95 %5.1f→%5.1f hi %5.1f→%5.1f | sung %4.1f→%4.1f hnr %4.1f→%4.1f' % (r['tag'], r['meta']['name'][:38], r['meta']['sdr'], r['meta']['ambShare'], r['meta']['vocShare'], t['lo'], e['lo'], t['p5'], e['p5'], t['median'], e['median'], t['p95'], e['p95'], t['hi'], e['hi'], r['true']['activity']['sung'], r['est']['activity']['sung'], r['true']['timbre']['hnr'], r['est']['timbre']['hnr']))
# 用产品里拿得到的量预测分离质量
sd = np.array([r['meta']['sdr'] for r in keep]); amb = np.array([r['meta']['ambShare'] for r in keep]); vs = np.array([r['meta']['vocShare'] for r in keep])
lv = np.array([r['meta']['vocalDb'] - r['meta']['mixDb'] for r in keep])
act = np.array([r['est']['activity']['share'] for r in keep])
ratio = amb / np.maximum(vs, 1e-3)
for nm, f in [('log vocShare', np.log10(vs)), ('ambShare', amb), ('amb/voc', ratio), ('log amb/voc', np.log10(ratio)), ('true vocal-mix dB', lv), ('est activity', act)]:
    print('%-18s spearman with SDR %.2f' % (nm, spearmanr(f, sd)[0]))
X = np.stack([np.ones(len(sd)), np.log10(vs), np.log10(ratio)], 1)
w, *_ = np.linalg.lstsq(X, sd, rcond=None); pred = X @ w
print('fit sdr ≈ %.2f + %.2f·log10(vocShare) + %.2f·log10(amb/voc)   R2=%.2f  resid sd %.2f' % (w[0], w[1], w[2], 1 - ((sd - pred) ** 2).sum() / ((sd - sd.mean()) ** 2).sum(), (sd - pred).std()))
X = np.stack([np.ones(len(sd)), np.log10(ratio)], 1)
w, *_ = np.linalg.lstsq(X, sd, rcond=None); pred = X @ w
print('fit sdr ≈ %.2f + %.2f·log10(amb/voc)   R2=%.2f  resid sd %.2f' % (w[0], w[1], 1 - ((sd - pred) ** 2).sum() / ((sd - sd.mean()) ** 2).sum(), (sd - pred).std()))
# 误差按预测质量分三档
q = np.digitize(pred, np.percentile(pred, [33, 67]))
def get(d, path):
    for k in path.split('.'):
        d = d.get(k) if isinstance(d, dict) else None
        if d is None: return None
    return d
for m in ['range.median', 'range.hi', 'range.lo', 'timbre.hnr', 'timbre.h1h2', 'timbre.tilt', 'vibrato.share', 'width.overall', 'diction.sibRate', 'tails.rt60', 'tails.at300']:
    line = '%-16s' % m
    for g in range(3):
        d = [abs(get(r['true'], m) - get(r['est'], m)) for r, gg in zip(keep, q) if gg == g and get(r['true'], m) is not None and get(r['est'], m) is not None]
        line += '  q%d: med %.2f p80 %.2f (n=%d)' % (g, np.median(d), np.percentile(d, 80), len(d))
    print(line)
print('pred terciles', np.percentile(pred, [33, 67]).round(2))
# 人群分布（真人声），用来定“比一般更…”的门槛
for m in ['timbre.hnr', 'timbre.h1h2', 'timbre.tilt', 'timbre.air', 'vibrato.share', 'vibrato.rate', 'vibrato.extent', 'diction.sibRate', 'diction.breathShare', 'width.overall', 'tails.rt60', 'tails.at300', 'tails.tailShare', 'range.span', 'range.inTune', 'harmony.share']:
    v = np.array([get(r['true'], m) for r in keep if get(r['true'], m) is not None], float)
    if m in ('vibrato.rate', 'vibrato.extent'): v = v[v > 0]
    print('%-20s n=%2d p10 %.2f p25 %.2f p50 %.2f p75 %.2f p90 %.2f' % (m, len(v), *np.percentile(v, [10, 25, 50, 75, 90])))
per = lambda m: np.array([ (get(r['true'], m) or 0) / max(1, r['true']['activity']['sung']) for r in keep])
for m in ['glide.slides', 'glide.scoops', 'glide.falls']:
    v = per(m) * 10; print('%-20s per 10 sung s: p10 %.2f p25 %.2f p50 %.2f p75 %.2f p90 %.2f' % (m, *np.percentile(v, [10, 25, 50, 75, 90])))
