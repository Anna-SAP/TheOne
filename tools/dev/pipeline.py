"""开发用：和浏览器端一致的分离流程（js/sepcore.js 的 numpy 版）+ CED 标签器，供批量评测脚本调用。"""
import numpy as np, onnxruntime as ort, subprocess
import feats

SR, N, HOP, BINS, FRAMES, SCALE = 22050, 2048, 512, 1024, 512, 2.0
HALF = N // 2 + 1
MARGIN = 32; STEP = FRAMES - 2 * MARGIN; SPAN = (FRAMES - 1) * HOP + N; KEEP = STEP * HOP; KEEP_FROM = (MARGIN + 2) * HOP
WIN = (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(N) / N)).astype(np.float64)
STAT_LO, STAT_HI = round(100 / (SR / N)), round(8000 / (SR / N))
B = '/tmp/s2p-work/out/build/'

def session(path, threads=1):
    so = ort.SessionOptions(); so.intra_op_num_threads = threads; so.inter_op_num_threads = 1
    return ort.InferenceSession(path, so, providers=['CPUExecutionProvider'])

class Models:
    def __init__(self, threads=1, tagger=True):
        self.sep = session(B + 'spleeter-vocals-q8-check/graph.onnx', threads)
        self.tag = session(B + 'ced-tiny-q8-check/graph.onnx', threads) if tagger else None

def decode(data_or_path, sr=SR):
    """mp3/任意格式 → [2, n] float32（22.05k）。传 bytes 走管道，传路径直接读文件"""
    if isinstance(data_or_path, (bytes, bytearray, memoryview)):
        p = subprocess.run(['ffmpeg', '-v', 'error', '-i', 'pipe:0', '-f', 'f32le', '-ac', '2', '-ar', str(sr), 'pipe:1'], input=bytes(data_or_path), capture_output=True)
    else:
        p = subprocess.run(['ffmpeg', '-v', 'error', '-i', data_or_path, '-f', 'f32le', '-ac', '2', '-ar', str(sr), 'pipe:1'], capture_output=True)
    x = np.frombuffer(p.stdout, np.float32)
    return x.reshape(-1, 2).T.copy()

def separate(x, models):
    """x [2, n] → vocals [2, n], frames dict(mix, voc, amb)（逐帧统计，帧移 512）"""
    n = x.shape[1]
    voc = np.zeros_like(x)
    nfr = int(np.ceil(n / HOP))
    fm, fv, fa = np.zeros(nfr), np.zeros(nfr), np.zeros(nfr)
    idx = np.arange(N)[None, :] + HOP * np.arange(FRAMES)[:, None]
    at = 0
    while at < n:
        out_len = min(KEEP, n - at); r0 = at - KEEP_FROM
        span = np.zeros((2, SPAN), np.float32)
        a, b = max(0, r0), min(n, r0 + SPAN)
        if b > a: span[:, a - r0:b - r0] = x[:, a:b]
        S = np.fft.rfft(span[:, idx] * WIN, axis=2)                    # [2, FRAMES, HALF]
        mag = (np.abs(S[:, :, :BINS]) * SCALE).astype(np.float32)
        mask = models.sep.run(None, {'x': mag[None]})[0][0]
        mask = np.clip(np.nan_to_num(mask), 0, 1)
        first = KEEP_FROM // HOP; k = int(np.ceil(out_len / HOP))
        e = (np.abs(S[:, first:first + k, STAT_LO:STAT_HI]) ** 2); mm = mask[:, first:first + k, STAT_LO:STAT_HI]
        f0 = at // HOP
        fm[f0:f0 + k] = e.sum((0, 2)); fv[f0:f0 + k] = (e * mm * mm).sum((0, 2)); fa[f0:f0 + k] = (e * ((mm > 0.25) & (mm < 0.75))).sum((0, 2))
        V = np.zeros_like(S); V[:, :, :BINS] = S[:, :, :BINS] * mask
        fr = np.fft.irfft(V, n=N, axis=2) * WIN
        y = np.zeros((2, SPAN))
        for t in range(FRAMES): y[:, t * HOP:t * HOP + N] += fr[:, t]
        voc[:, at:at + out_len] = (y * 2 / 3)[:, KEEP_FROM:KEEP_FROM + out_len]
        at += KEEP
    return voc, {'mix': fm, 'voc': fv, 'amb': fa}

def tag(mono22, models, win=10.0, hop=5.0):
    """22.05k 单声道 → 每个窗一行：logits [W, 527], embed [W, 192]。窗 10 秒、步长 hop 秒；不足一个窗的补零"""
    x = feats.resample(mono22.astype(np.float32))
    W = int(win * 16000); H = int(hop * 16000)
    starts = list(range(0, max(1, len(x) - W + 1), H))
    if not starts or starts[-1] + W < len(x): starts.append(max(0, len(x) - W))
    lg, em = [], []
    for s in starts:
        seg = x[s:s + W]
        if len(seg) < W: seg = np.concatenate([seg, np.zeros(W - len(seg), np.float32)])
        f = feats.mel_db(seg, frames=1000).T[None]
        l, e = models.tag.run(None, {'feats': f})
        lg.append(l[0]); em.append(e[0])
    return np.stack(lg), np.stack(em), np.array(starts) / 16000

def hpss(mono22, kernel=31):
    import librosa
    S = librosa.stft(mono22, n_fft=2048, hop_length=512)
    Hm, Pm = librosa.decompose.hpss(S, kernel_size=(kernel, kernel), margin=(1.0, 1.0))
    return librosa.istft(Hm, hop_length=512, length=len(mono22)), librosa.istft(Pm, hop_length=512, length=len(mono22))
