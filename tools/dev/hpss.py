"""开发用：把一条 WAV 拆成谐波/打击两层（中值滤波 HPSS），各存一个文件。用法: python hpss.py in.wav outprefix"""
import sys, numpy as np, soundfile as sf, librosa
x, sr = sf.read(sys.argv[1], dtype='float32', always_2d=True); m = x.mean(1)
S = librosa.stft(m, n_fft=2048, hop_length=512)
H, P = librosa.decompose.hpss(S, kernel_size=(31, 31), margin=(1.0, 1.0))
sf.write(sys.argv[2] + '_harm.wav', librosa.istft(H, hop_length=512, length=len(m)), sr, subtype='PCM_16')
sf.write(sys.argv[2] + '_perc.wav', librosa.istft(P, hop_length=512, length=len(m)), sr, subtype='PCM_16')
