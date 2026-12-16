"""开发用：MUSDB18-HQ 测试集的片段（混音 + 真人声）→ 22.05k → 过一遍和浏览器一致的分离 → 存下 混音 / 真人声 / 分离人声 三个 WAV 和每段的统计。
用法: python calib_prepare.py <shard...>"""
import sys, io, json, os, numpy as np, soundfile as sf, pyarrow.parquet as pq, subprocess
sys.path.insert(0, '/tmp/s2p-work/scripts')
import pipeline as P
out = '/tmp/s2p-work/data/calib'; os.makedirs(out, exist_ok=True)
M = P.Models(threads=1, tagger=False)
def to22(b):
    p = subprocess.run(['ffmpeg', '-v', 'error', '-i', 'pipe:0', '-f', 'f32le', '-ac', '2', '-ar', '22050', 'pipe:1'], input=b, capture_output=True)
    return np.frombuffer(p.stdout, np.float32).reshape(-1, 2).T.copy()
def sdr(ref, est):
    return float(10 * np.log10((np.sum(ref ** 2) + 1e-9) / (np.sum((ref - est) ** 2) + 1e-9)))
meta = []; k = 0
for shard in sys.argv[1:]:
    pf = pq.ParquetFile(shard)
    for batch in pf.iter_batches(batch_size=1):
        r = batch.to_pylist()[0]
        tag = '%03d' % k; k += 1
        name = r['path_mix'].split('/')[2] + ' #' + r['path_mix'].split('/')[-1].replace('.wav', '')
        if os.path.exists(f'{out}/{tag}_est.wav'): continue
        mix = to22(r['audio_mix']['bytes']); voc = to22(r['audio_vocal']['bytes'])
        n = min(mix.shape[1], voc.shape[1]); mix, voc = mix[:, :n], voc[:, :n]
        est, fr = P.separate(mix, M)
        sm = fr['mix'].sum() + 1e-12
        vrms = 10 * np.log10((voc ** 2).mean() + 1e-12); mrms = 10 * np.log10((mix ** 2).mean() + 1e-12)
        row = {'tag': tag, 'name': name, 'seconds': n / 22050, 'vocalDb': float(vrms), 'mixDb': float(mrms),
               'sdr': sdr(voc, est), 'sdrAcc': sdr(mix - voc, mix - est), 'vocShare': float(fr['voc'].sum() / sm), 'ambShare': float(fr['amb'].sum() / sm)}
        for nm, sig in (('mix', mix), ('true', voc), ('est', est)):
            sf.write(f'{out}/{tag}_{nm}.wav', sig.T, 22050, subtype='PCM_16')
        json.dump(row, open(f'{out}/{tag}.json', 'w')); print(json.dumps(row), flush=True)
