"""看一首歌的标签器时间线（浏览器端导出的 tags.json）：每个窗的头几个 AudioSet 类"""
import sys, json, csv, numpy as np
labels = [r['display_name'] for r in csv.DictReader(open('/tmp/s2p-work/models/tag/sherpa-onnx-ced-tiny-audio-tagging-2024-04-19/class_labels_indices.csv'))]
tags = json.load(open(sys.argv[1])); kind = sys.argv[2]; top = int(sys.argv[3]) if len(sys.argv) > 3 else 7
skip = {'Music', 'Musical instrument'}
for w in tags[kind]:
    p = 1 / (1 + np.exp(-np.array(w['logits'])))
    o = [i for i in np.argsort(-p) if labels[i] not in skip][:top]
    print('%5.0f  ' % w['t'] + '  '.join('%s %.2f' % (labels[i][:22], p[i]) for i in o))
