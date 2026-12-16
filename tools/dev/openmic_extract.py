"""开发用：把 OpenMIC-2018（HF 镜像 CPJKU/openmic 的 parquet）逐条过一遍分离 + 标签器，存下每条的 logits / embed / 统计。
用法: python openmic_extract.py <split:test|train> <worker> <nworkers> [limit]"""
import sys, time, numpy as np, pyarrow.parquet as pq
sys.path.insert(0, '/tmp/s2p-work/scripts')
import pipeline as P
split, wk, nw = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]); limit = int(sys.argv[4]) if len(sys.argv) > 4 else 10 ** 9
pf = pq.ParquetFile(f'/tmp/s2p-work/data/openmic/shard_{split}_0.parquet')
M = P.Models(threads=1)
names, Y, MASK, LG, EM, ST = [], [], [], [], [], []
out = f'/tmp/s2p-work/data/openmic/feat_{split}_{wk}of{nw}.npz'
def save():
    np.savez_compressed(out, names=np.array(names), Y=np.array(Y, np.float32), mask=np.array(MASK, np.int8),
                        logits=np.array(LG, np.float16), embed=np.array(EM, np.float16), stats=np.array(ST, np.float32))
import os
seen = set()
if os.path.exists(out):                      # 续跑：已经算过的片段直接跳过
    z = np.load(out, allow_pickle=False)
    names = [str(v) for v in z['names']]; Y = list(z['Y']); MASK = list(z['mask']); LG = list(z['logits']); EM = list(z['embed']); ST = list(z['stats'])
    seen = set(names); print(f'{split} w{wk}: resume from {len(names)} clips', flush=True)
i = -1; done = len(names); base = done; t0 = time.time()
for batch in pf.iter_batches(batch_size=16):
    rows = batch.to_pylist()
    for r in rows:
        i += 1
        if i % nw != wk: continue
        if done >= limit: break
        if r['filename'] in seen: continue
        try:
            x = P.decode(r['mp3_bytes'])
            n = 220500
            x = x[:, :n] if x.shape[1] >= n else np.concatenate([x, np.zeros((2, n - x.shape[1]), np.float32)], 1)
            voc, fr = P.separate(x, M)
            acc = x - voc
            am = acc.mean(0)
            lg, em = [], []
            for sig in (x.mean(0), am, voc.mean(0)):
                l, e, _ = P.tag(sig, M, hop=10.0)
                lg.append(l[0]); em.append(e[0])
            sm = fr['mix'].sum() + 1e-12
            # 统计：人声能量占比、掩码拿不准的能量占比、人声轨相对混音的电平（dB）、人声轨有声帧占比
            vf = fr['voc'] / (fr['mix'] + 1e-12)
            st = [fr['voc'].sum() / sm, fr['amb'].sum() / sm, 10 * np.log10((voc ** 2).mean() / ((x ** 2).mean() + 1e-12) + 1e-12), float((vf > 0.25).mean())]
        except Exception as e:
            print('fail', r['filename'], e, flush=True); continue
        names.append(r['filename']); Y.append(r['true']); MASK.append(r['mask']); LG.append(lg); EM.append(em); ST.append(st)
        done += 1
        if done % 200 == 0:
            save(); print(f'{split} w{wk}: {done} clips, {(time.time() - t0) / max(1, done - base):.2f}s/clip', flush=True)
    if done >= limit: break
save(); print(f'{split} w{wk}: finished {done} clips, {(time.time() - t0) / max(1, done - base):.2f}s/clip', flush=True)
