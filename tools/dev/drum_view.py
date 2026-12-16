import sys, json, csv, numpy as np
labels = [r['display_name'] for r in csv.DictReader(open('/tmp/s2p-work/models/tag/sherpa-onnx-ced-tiny-audio-tagging-2024-04-19/class_labels_indices.csv'))]
P = json.load(open(sys.argv[1])); tags = json.load(open(sys.argv[2]))
W, b = np.array(P['W']), np.array(P['b']); ci = {n: i for i, n in enumerate(P['classes'])}
want = ['Drum kit', 'Drum', 'Snare drum', 'Bass drum', 'Percussion', 'Cymbal', 'Hi-hat', 'Drum machine', 'Bass guitar', 'Electric guitar', 'Acoustic guitar', 'Synthesizer', 'Singing', 'Speech']
ix = [labels.index(w) for w in want]
print('  t   probe: drums cymb bass  | ' + ' '.join(w[:9].rjust(9) for w in want))
for w in tags['accomp'][::2]:
    s = W @ np.array(w['embed']) + b; p = 1 / (1 + np.exp(-np.array(w['logits'])))
    print('%4.0f        %5.1f %5.1f %5.1f | ' % (w['t'], s[ci['drums']], s[ci['cymbals']], s[ci['bass']]) + ' '.join(('%.2f' % p[i]).rjust(9) for i in ix))
