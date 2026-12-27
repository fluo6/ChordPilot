"""Ordered one-to-one label transitions; for evaluation only, never detection."""
from collections import defaultdict


def pair_transitions(targets, detected):
    """Return detected indices or None in target order. Rows: (time, label-key[, tolerance])."""
    refs, events = defaultdict(list), defaultdict(list)
    for i, (t, key, tolerance) in enumerate(targets):
        refs[key].append((t, i, tolerance))
    for i, (t, key) in enumerate(detected):
        events[key].append((t, i))
    result = [None] * len(targets)
    for key, group in refs.items():
        left, right = sorted(group), sorted(events[key])
        # One monotone assignment per kind of transition. Preserve the first
        # equally good reference/detection at ties; never match an opposite change.
        prev = [(0, 0)] * (len(right) + 1)
        moves = []
        for a, _, tol in left:
            row = [(0, 0)]; directions = bytearray(len(right)+1)
            for j, (b, _) in enumerate(right, 1):
                best, direction = prev[j], 0
                if row[-1] > best:
                    best, direction = row[-1], 1
                error = abs(a-b)
                if error <= tol + 1e-9:
                    count, score = prev[j-1]; paired = count+1, score-round(error*1e9)
                    if paired > best:
                        best, direction = paired, 2
                row.append(best); directions[j] = direction
            moves.append(directions); prev = row
        i, j = len(left), len(right)
        while i and j:
            direction = moves[i-1][j]
            if direction == 2:
                result[left[i-1][1]] = right[j-1][1]; i -= 1; j -= 1
            elif direction == 1:
                j -= 1
            else:
                i -= 1
    return result
