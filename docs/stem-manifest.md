# Stem lane manifest, version 1

A successful stem bundle can contain a versioned `manifest`. Lane records describe a stable `id` (the name used in the audio arrays), instrument `role`, source `model`, playback `mode`, and optional `parent`. Files still live in the existing `stems` and `extra_stems` arrays. The manifest does not store paths or opaque web-media references. An optional lane may stay in the metadata when its media is missing, but should not create a player.

| Mode | Meaning |
| --- | --- |
| `base` | Primary mix lane. |
| `component` | A disjoint component of a named base lane. While any such component is explicitly enabled, the combined parent is not also played. |
| `solo` | An alternative with no proven additive relationship. Audition on its own with **Solo only**. Its volume is adjustable; no Mute control applies because this lane is never summed into the mix. |

Legacy bundles infer piano, guitar and residual accompaniment in `extra_stems` as components of the combined `other` lane. They still start muted. Independent custom decompositions may declare a base parent explicitly. No lane count is fixed. Unknown models remain `unknown` rather than being inferred from a cache path. New backend responses include the Demucs model and, when applicable, the actual model selected for the vocal cascade. A derivative-of relationship is at most one level deep; unresolvable or malformed relationships are solo-only rather than combined with the parent.

Solo auditions one available lane regardless of its stored mix mute, including primary lanes. Exiting Solo restores the independent mix mute and volume settings. The M control edits the normal mix even while soloing. An unavailable lane cannot be auditioned.

A component that is absent on open does not suppress its parent. Exact duplicate playable media references are removed from the active mix. This does not deduplicate byte-identical audio registered under unrelated identifiers; use a single media reference per file. If manually selecting only one component, the mixer plays that component rather than silently adding the rest of the combined track. A saved old session is upconverted in memory on load and written in its existing session format only when saved. The file and the original media stay untouched. New model routing, persistent arbitrary mixer settings and DAW acceptance are separate work.
