"""把探针套到一首歌的标签时间线上：每个伴奏窗里超过“误报率 15%”阈值的乐器"""
import sys, json, numpy as np
P = json.load(open(sys.argv[1])); tags = json.load(open(sys.argv[2])); kind = sys.argv[3] if len(sys.argv) > 3 else 'accomp'
W, b = np.array(P['W']), np.array(P['b'])
for w in tags[kind]:
    s = W @ np.array(w['embed']) + b
    hits = []
    for c, name in enumerate(P['classes']):
        r = P['report'][name]
        lvl = '**' if s[c] > r['f02'] else '*' if s[c] > r['f05'] else '' if s[c] > r['f15'] else None
        if lvl is not None: hits.append((s[c] - r['f15'], '%s%s %.1f' % (name[:9], lvl, s[c])))
    print('%5.0f  ' % w['t'] + '  '.join(h for _, h in sorted(hits, reverse=True)))
