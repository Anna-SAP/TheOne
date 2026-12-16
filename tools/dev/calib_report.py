"""标定：同一段歌，真人声 vs 自动分离人声，两边各量一遍，看每个读数差多少"""
import json, sys, numpy as np
from scipy.stats import spearmanr, pearsonr
rows = [json.loads(l) for l in open('/tmp/s2p-work/out/calib_voice.jsonl')]
def get(d, path):
    for k in path.split('.'):
        if d is None: return None
        d = d.get(k) if isinstance(d, dict) else None
    return d
keep = [r for r in rows if r['true']['activity']['sung'] >= 8]
print('segments', len(rows), 'with >=8s singing in the true stem:', len(keep))
sd = np.array([r['meta']['sdr'] for r in keep]); print('SDR percentiles 10/25/50/75/90:', np.percentile(sd, [10, 25, 50, 75, 90]).round(1))
amb = np.array([r['meta']['ambShare'] for r in keep]); vs = np.array([r['meta']['vocShare'] for r in keep])
print('ambShare pct:', np.percentile(amb, [10, 50, 90]).round(3), ' vocShare pct:', np.percentile(vs, [10, 50, 90]).round(3))
print('corr(sdr, ambShare)=%.2f  corr(sdr, vocShare)=%.2f' % (spearmanr(sd, amb)[0], spearmanr(sd, vs)[0]))
M = ['activity.share', 'activity.sung', 'activity.first', 'range.lo', 'range.hi', 'range.p5', 'range.median', 'range.p95', 'range.span', 'range.inTune', 'range.tuning',
     'vibrato.share', 'vibrato.rate', 'vibrato.extent', 'vibrato.count', 'vibrato.held',
     'timbre.hnr', 'timbre.h1h2', 'timbre.tilt', 'timbre.air', 'timbre.high.h1h2', 'timbre.low.h1h2', 'timbre.high.hnr', 'timbre.low.hnr',
     'diction.sibRate', 'diction.sibLevel', 'diction.farRate', 'diction.breaths', 'diction.breathShare',
     'width.overall', 'width.notes', 'harmony.share', 'harmony.checked',
     'tails.rt60', 'tails.t20', 'tails.at120', 'tails.at300', 'tails.tailShare', 'tails.floorShare', 'tails.echoCount', 'tails.echoDelay', 'tails.rtCount',
     'glide.slides', 'glide.scoops', 'glide.falls', 'glide.flips', 'glide.notes', 'glide.runs']
print('%-20s %3s %7s %7s %8s %8s %8s %8s   %s' % ('measure', 'n', 'pearson', 'spearm', 'medAbs', 'p90Abs', 'bias', 'trueIQR', 'true p10/p50/p90'))
out = {}
for m in M:
    a = [(get(r['true'], m), get(r['est'], m), r['meta']['sdr'], r['meta']['ambShare']) for r in keep]
    a = [(x, y, s, b) for x, y, s, b in a if isinstance(x, (int, float)) and isinstance(y, (int, float))]
    if len(a) < 8: print('%-20s %3d  (too few)' % (m, len(a))); continue
    x = np.array([v[0] for v in a], float); y = np.array([v[1] for v in a], float); s = np.array([v[2] for v in a]); b = np.array([v[3] for v in a])
    d = y - x
    pr = pearsonr(x, y)[0] if x.std() > 0 and y.std() > 0 else float('nan'); sr_ = spearmanr(x, y)[0] if x.std() > 0 and y.std() > 0 else float('nan')
    iqr = np.subtract(*np.percentile(x, [75, 25]))
    ce = spearmanr(np.abs(d), s)[0] if np.abs(d).std() > 0 else float('nan'); cb = spearmanr(np.abs(d), b)[0] if np.abs(d).std() > 0 else float('nan')
    out[m] = dict(n=len(a), pearson=pr, spearman=sr_, med=float(np.median(np.abs(d))), p90=float(np.percentile(np.abs(d), 90)), bias=float(np.median(d)), iqr=float(iqr))
    print('%-20s %3d %7.2f %7.2f %8.2f %8.2f %8.2f %8.2f   %s   err~sdr %.2f err~amb %.2f' % (m, len(a), pr, sr_, np.median(np.abs(d)), np.percentile(np.abs(d), 90), np.median(d), iqr, np.percentile(x, [10, 50, 90]).round(2), ce, cb))
json.dump(out, open('/tmp/s2p-work/out/calib_report.json', 'w'), indent=1)
