#!/usr/bin/env python3
"""标定 Song2Prompt 的两组数：
  - 分离质量的估计式（js/stems.js 的 qualityOf：只用产品里拿得到的量，估这首歌分得干不干净）
  - 人声各项读数在“自动分离的人声轨”上有多可靠（js/evidence.js 的 REL），以及“比一般更……”的参照分布（REF）
只在重新标定时才需要跑，页面本身不依赖 Python。

办法：找一批有真人声分轨的歌（混音 + 人声），同一段分别在真人声轨和本应用分离出来的人声轨上量一遍，看两边差多少。

三步：

  1) 准备片段：混音过一遍和浏览器里一样的分离，存下 混音 / 真人声 / 分离人声 三个 WAV（22.05 kHz）和每段的统计

       python tools/calibrate.py prepare --parquet <片段.parquet ...> --build <build 目录> --out <标定目录>

     parquet 每行一段：audio_mix.bytes、audio_vocal.bytes（任意 ffmpeg 能解的格式）、path_mix（用来取歌名）。
     我们用的是 MUSDB18-HQ 测试集切成的片段（87 段、19 首歌，每段约 47.5 秒）。
     <build 目录> 是 tools/build_models.py 的输出目录（用里面量化后再还原的权重，和页面里实际跑的数值一致）。

  2) 在两条人声轨上各量一遍（用的就是页面里的 js/voice.js）

       node tools/calibrate_voice.js <标定目录> calib_voice.jsonl

  3) 出报告

       python tools/calibrate.py report --voice calib_voice.jsonl

     报告里有：真实分离质量（SDR）和“拿不准的能量 ÷ 判给人声的能量”的拟合式；按质量分三档后各项读数的误差；
     各项读数在真人声轨与分离人声轨之间的相关；真人声轨上各项读数的分位数。

依赖: numpy scipy onnxruntime pyarrow soundfile；解码用 ffmpeg
数据: MUSDB18-HQ，Rafii, Liutkus, Stöter, Mimilakis, Bittner, "MUSDB18-HQ - an uncompressed version of MUSDB18", 2019（仅供研究用途，不随仓库分发）
"""
import argparse
import json
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from train_probe import decode, separate  # noqa: E402  和浏览器端逐步对应的分离流程（numpy 版）


def sdr(ref, est):
    return float(10 * np.log10((np.sum(ref ** 2) + 1e-9) / (np.sum((ref - est) ** 2) + 1e-9)))


def cmd_prepare(a):
    import onnxruntime as ort
    import pyarrow.parquet as pq
    import soundfile as sf

    so = ort.SessionOptions()
    so.intra_op_num_threads = a.threads
    sess = ort.InferenceSession(os.path.join(a.build, 'spleeter-vocals-q8-check', 'graph.onnx'), so, providers=['CPUExecutionProvider'])
    os.makedirs(a.out, exist_ok=True)
    k = 0
    for shard in a.parquet:
        for batch in pq.ParquetFile(shard).iter_batches(batch_size=1):
            r = batch.to_pylist()[0]
            tag = '%03d' % k
            k += 1
            if os.path.exists(os.path.join(a.out, tag + '.json')):
                continue                                  # 续跑
            parts = r['path_mix'].split('/')
            name = (parts[2] if len(parts) > 2 else parts[0]) + ' #' + parts[-1].replace('.wav', '')
            mix, voc = decode(r['audio_mix']['bytes']), decode(r['audio_vocal']['bytes'])
            n = min(mix.shape[1], voc.shape[1])
            mix, voc = mix[:, :n], voc[:, :n]
            est, fr = separate(mix, sess)
            sm = fr['mix'].sum() + 1e-12
            row = {'tag': tag, 'name': name, 'seconds': n / 22050,
                   'vocalDb': float(10 * np.log10((voc ** 2).mean() + 1e-12)), 'mixDb': float(10 * np.log10((mix ** 2).mean() + 1e-12)),
                   'sdr': sdr(voc, est), 'sdrAcc': sdr(mix - voc, mix - est),
                   'vocShare': float(fr['voc'].sum() / sm), 'ambShare': float(fr['amb'].sum() / sm)}
            for nm, sig in (('mix', mix), ('true', voc), ('est', est)):
                sf.write(os.path.join(a.out, '%s_%s.wav' % (tag, nm)), sig.T, 22050, subtype='PCM_16')
            json.dump(row, open(os.path.join(a.out, tag + '.json'), 'w'))
            print(json.dumps(row), flush=True)


def get(d, path):
    for key in path.split('.'):
        d = d.get(key) if isinstance(d, dict) else None
        if d is None:
            return None
    return d


MEASURES = ['activity.share', 'activity.sung', 'activity.first', 'range.lo', 'range.hi', 'range.p5', 'range.median', 'range.p95',
            'vibrato.share', 'vibrato.rate', 'vibrato.extent', 'timbre.hnr', 'timbre.h1h2', 'timbre.tilt', 'timbre.air',
            'diction.sibRate', 'diction.farRate', 'diction.breathShare', 'width.overall', 'harmony.share',
            'tails.rt60', 'tails.at300', 'tails.echoCount', 'glide.slides', 'glide.scoops', 'glide.falls', 'glide.notes']
POPULATION = ['timbre.hnr', 'timbre.h1h2', 'timbre.tilt', 'vibrato.share', 'diction.sibRate', 'diction.breathShare', 'width.overall', 'tails.rt60']


def cmd_report(a):
    from scipy.stats import spearmanr

    rows = [json.loads(line) for line in open(a.voice)]
    keep = [r for r in rows if r['true']['activity']['sung'] >= 8]
    tracks = sorted(set(r['meta']['name'].rsplit(' #', 1)[0] for r in keep))
    print('片段 %d，其中真人声轨上唱了 8 秒以上的 %d 段，来自 %d 首歌' % (len(rows), len(keep), len(tracks)))

    # 1. 分离质量的估计式
    sd = np.array([r['meta']['sdr'] for r in keep])
    amb = np.array([r['meta']['ambShare'] for r in keep])
    vs = np.array([r['meta']['vocShare'] for r in keep])
    ratio = np.log10(amb / np.maximum(vs, 1e-3))
    X = np.stack([np.ones(len(sd)), ratio], 1)
    w, *_ = np.linalg.lstsq(X, sd, rcond=None)
    pred = X @ w
    r2 = 1 - ((sd - pred) ** 2).sum() / ((sd - sd.mean()) ** 2).sum()
    print('\n真实 SDR 的分位数 10/25/50/75/90: %s' % np.percentile(sd, [10, 25, 50, 75, 90]).round(1))
    print('SDR ≈ %.2f %+.2f·log10(拿不准的能量 ÷ 判给人声的能量)   R² = %.2f，残差的标准差 %.2f dB，秩相关 %.2f'
          % (w[0], w[1], r2, (sd - pred).std(), spearmanr(ratio, sd)[0]))
    cut = np.percentile(pred, [33, 67])
    print('估计值的三分位点（好 / 一般 / 差 的分界）: %s' % cut.round(2))

    # 2. 各项读数：真人声轨 vs 分离人声轨
    tier = np.digitize(pred, cut)                     # 0 差、1 一般、2 好
    print('\n%-20s %3s %7s | 误差的中位数 / 80 分位，按估计的分离质量分三档（差 → 一般 → 好）' % ('读数', 'n', '秩相关'))
    for m in MEASURES:
        pairs = [(get(r['true'], m), get(r['est'], m), t) for r, t in zip(keep, tier)]
        pairs = [(x, y, t) for x, y, t in pairs if isinstance(x, (int, float)) and isinstance(y, (int, float))]
        if len(pairs) < 8:
            print('%-20s %3d  （太少）' % (m, len(pairs)))
            continue
        x, y, t = (np.array([p[i] for p in pairs], float) for i in range(3))
        rho = spearmanr(x, y)[0] if x.std() > 0 and y.std() > 0 else float('nan')
        cells = []
        for g in range(3):
            d = np.abs(y - x)[t == g]
            cells.append('%.2f / %.2f (n=%d)' % (np.median(d), np.percentile(d, 80), len(d)) if len(d) else '—')
        print('%-20s %3d %7.2f | %s' % (m, len(pairs), rho, '   '.join(cells)))

    # 3. 参照分布：真人声轨上各项读数的分位数（“比一般更……”都是和这组数比）
    print('\n真人声轨上的分位数 10 / 25 / 50 / 75 / 90：')
    for m in POPULATION:
        v = np.array([get(r['true'], m) for r in keep if get(r['true'], m) is not None], float)
        print('%-20s n=%2d  %s' % (m, len(v), np.percentile(v, [10, 25, 50, 75, 90]).round(2)))
    for m in ['glide.slides', 'glide.scoops']:
        v = np.array([(get(r['true'], m) or 0) / max(1, r['true']['activity']['sung']) * 10 for r in keep])
        print('%-20s 每唱 10 秒  %s' % (m, np.percentile(v, [10, 25, 50, 75, 90]).round(2)))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd', required=True)
    p = sub.add_parser('prepare')
    p.add_argument('--parquet', nargs='+', required=True)
    p.add_argument('--build', required=True)
    p.add_argument('--out', required=True)
    p.add_argument('--threads', type=int, default=2)
    p.set_defaults(fn=cmd_prepare)
    r = sub.add_parser('report')
    r.add_argument('--voice', required=True)
    r.set_defaults(fn=cmd_report)
    a = ap.parse_args()
    a.fn(a)


if __name__ == '__main__':
    main()
