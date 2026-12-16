#!/usr/bin/env python3
"""把乐器探针（train_probe.py 的输出）和 AudioSet 的类别名写成 js/tagdata.js。

用法:
    python tools/build_tagdata.py <probe.json> <class_labels_indices.csv> js/tagdata.js

probe.json 由 tools/train_probe.py train 生成；class_labels_indices.csv 来自 CED 模型的发布包
（sherpa-onnx-ced-tiny-audio-tagging-2024-04-19，与 AudioSet 官方的 527 类顺序一致）。
"""
import csv
import json
import sys


def num(v, digits=4):
    s = ('%.' + str(digits) + 'g') % v
    if 'e' in s:
        s = repr(float(s))
    if s.startswith('0.'):
        s = s[1:]
    elif s.startswith('-0.'):
        s = '-' + s[2:]
    return s


def main():
    probe_path, labels_path, out_path = sys.argv[1:4]
    P = json.load(open(probe_path, encoding='utf-8'))
    labels = [r['display_name'] for r in csv.DictReader(open(labels_path, encoding='utf-8'))]
    assert len(labels) == 527, len(labels)
    R = [P['report'][c] for c in P['classes']]
    lines = []
    lines.append('/*')
    lines.append(' * Song2Prompt：声音类别模型用到的数据（由 tools/build_tagdata.py 生成，不要手改）。')
    lines.append(' *')
    lines.append(' * labels  AudioSet 的 527 个类别名，顺序与模型输出一致。')
    lines.append(' * probe   乐器探针：模型 192 维向量上的 20 个线性分类器，训练数据是 OpenMIC-2018（CC BY 4.0）的官方训练划分')
    lines.append(' *         （%d 条 10 秒片段；每条先过本应用的分离，取伴奏轨和整曲两种条件一起训练）。' % P['n_train'])
    lines.append(' *         下面四条线是在官方测试划分（%d 条）的反例上定的：very / strong / clear / weak = 误报率 0.5%% / 2%% / 5%% / 15%% 对应的分数。' % P['n_test'])
    lines.append(' *         auc 是测试集上的 ROC-AUC，recall 是四条线各自能认出多少正例。OpenMIC 不是流行音乐制作，')
    lines.append(' *         换到流行歌上这些数只会更差：下游据此封顶置信度，不把它当成确定结论。')
    lines.append(' *         head 是模型自带的分类头里和这件乐器同类的 AudioSet 类别（family，类别序号；同类里取概率最大的），')
    lines.append(' *         以及这个概率在 OpenMIC 正例里的 5% / 10% 分位（p05 / p10，伴奏轨条件）。只有吉他和钢琴两类的分位够高、')
    lines.append(' *         有判别力：探针过线而这个概率低得不像真有这件乐器时，下游不算数或降低置信度。')
    lines.append(' */')
    lines.append('(function (root) {')
    lines.append("  'use strict';")
    lines.append('  var data = {')
    lines.append('    labels: ' + json.dumps(labels, ensure_ascii=False) + ',')
    lines.append('    probe: {')
    lines.append('      classes: ' + json.dumps(P['classes']) + ',')
    lines.append('      trainClips: %d, testClips: %d,' % (P['n_train'], P['n_test']))
    lines.append('      auc: [' + ', '.join(num(r['auc'], 3) for r in R) + '],')
    lines.append('      very: [' + ', '.join(num(r['f005'], 4) for r in R) + '],')
    lines.append('      strong: [' + ', '.join(num(r['f02'], 4) for r in R) + '],')
    lines.append('      clear: [' + ', '.join(num(r['f05'], 4) for r in R) + '],')
    lines.append('      weak: [' + ', '.join(num(r['f15'], 4) for r in R) + '],')
    lines.append('      recall: [' + ', '.join('[%s, %s, %s, %s]' % (num(r['rec005'], 2), num(r['rec02'], 2), num(r['rec05'], 2), num(r['rec15'], 2)) for r in R) + '],')
    lines.append('      head: {')
    lines.append('        family: [' + ', '.join('[' + ', '.join(str(labels.index(n)) for n in r['head']['family']) + ']' for r in R) + '],')
    lines.append('        p05: [' + ', '.join(num(r['head']['p05'], 2) for r in R) + '],')
    lines.append('        p10: [' + ', '.join(num(r['head']['p10'], 2) for r in R) + ']')
    lines.append('      },')
    lines.append('      b: [' + ', '.join(num(v, 5) for v in P['b']) + '],')
    lines.append('      W: [')
    for i, w in enumerate(P['W']):
        lines.append('        [' + ','.join(num(v, 4) for v in w) + ']' + (',' if i + 1 < len(P['W']) else ''))
    lines.append('      ]')
    lines.append('    }')
    lines.append('  };')
    lines.append('  root.TheOne = root.TheOne || {};')
    lines.append('  root.TheOne.tagdata = data;')
    lines.append("  if (typeof module !== 'undefined' && module.exports) module.exports = data;")
    lines.append("})(typeof self !== 'undefined' ? self : globalThis);")
    with open(out_path, 'w', encoding='utf-8') as f:
        f.write('\n'.join(lines) + '\n')
    print('wrote', out_path)


if __name__ == '__main__':
    main()
