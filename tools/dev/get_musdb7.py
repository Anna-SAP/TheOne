import musdb, sys
db = musdb.DB(root='/tmp/s2p-work/data/musdb7', download=True)
print('tracks', len(db.tracks))
for t in db.tracks[:5]: print(t.name, t.rate, t.audio.shape)
