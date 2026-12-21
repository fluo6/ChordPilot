# Whole-song structure benchmark, 21 December 2026

Keep the current detector experimental. On the three held-out performances it improves grouping over both baselines, but it misses every Big Thanks boundary at 0.5 s. On San Francisco the legacy template has higher boundary F1 at both tolerances. The candidate assigns no supported semantic roles on any of the six recordings.

## Frozen references for #49, #6 and #7

The [split manifest](salami-six-recordings.json) records file and annotation hashes, clocks and source URLs. Use 974, 1086 and 1234 for development. Reserve 1022, 1166 and 1374 for evaluation. Artists and works are disjoint. Waiting for Silence remains excluded because of the unresolved 13.06 ms clock discrepancy.

1. Verify each original MP3 against its encoded hash. Decode the first audio stream as mono signed little-endian 16-bit PCM at 22,050 Hz and check the PCM hash and frame count. Use the whole recording for prediction. Keep the labels out of inference.
2. Read both annotation streams for each layer from the pinned [SALAMI release](https://github.com/DDMAL/salami-data-public/tree/8e4f95d18a3ab628c53011fa5a43e9d3be27965d) under `annotations/<id>/parsed/textfile{1,2}_{uppercase,functions}.txt`. The annotators array follows file order. Verify each file hash. Pair each label with the next distinct timestamp. Ignore a zero-length initial silence. Mark conflicting simultaneous function labels unknown.
3. Use uppercase segments for repeating groups and functions for semantic roles. Score each annotator separately and average the two scores. Retain disagreement. There is no consensus label or independent bar grid. A future adjudication should use a third listener blinded to predictions and retain both originals.
4. The registration reports show zero offset in all ten parts of each recording at 23.22 ms resolution, with all 30 wrong-track comparisons rejected. This supports timing alignment but cannot establish historical byte identity. Clip reference intervals to the manifest's `scored` range. The range excludes unsupported edges. Coverage totals 1,254.110 s of 1,260.885 s.
5. Set `duration` to full duration on both documents. Use matching `source_hash` values. Set the reference's `evaluation_window` to the scored pair and supply segments with numeric `start`, `end` and `group`. Provide full-length prediction segments and their estimated bar starts in `bars`. Run `python scripts/testing/structure-benchmark.py --reference reference.json --prediction prediction.json --output report.json`. The evaluator clips predictions after generating the template on the original grid. Crop edges do not count as detected boundaries.

## Replay

The Windows review reproduced all twelve evaluations from stored predictions and reference streams. Resource columns come from the original Linux runs. Boundary columns show F1 at 0.5 s and 3 s. The last three rows are held out. The one-group baseline has no internal boundaries.

| ID | Work | Candidate | Template | Pairwise F1, candidate / template / one group | Wall s / CPU s / peak MiB |
|---|---|---|---|---|---|
| 974 | Never Been in love | 0.137 / 0.310 | 0.043 / 0.366 | 0.328 / 0.319 / 0.315 | 27.6 / 27.4 / 425.1 |
| 1086 | Apple | 0.174 / 0.614 | 0.000 / 0.173 | 0.419 / 0.402 / 0.431 | 4.5 / 4.7 / 280.3 |
| 1234 | The Monkey and The Lion | 0.050 / 0.477 | 0.000 / 0.439 | 0.449 / 0.350 / 0.425 | 4.5 / 4.8 / 282.0 |
| 1022 | San Francisco | 0.148 / 0.293 | 0.195 / 0.390 | 0.452 / 0.391 / 0.397 | 4.7 / 4.9 / 283.8 |
| 1166 | Big Thanks | 0.000 / 0.268 | 0.000 / 0.249 | 0.528 / 0.356 / 0.486 | 5.1 / 5.3 / 286.9 |
| 1374 | Extinguish | 0.167 / 0.444 | 0.100 / 0.150 | 0.482 / 0.305 / 0.370 | 4.3 / 4.4 / 279.0 |
