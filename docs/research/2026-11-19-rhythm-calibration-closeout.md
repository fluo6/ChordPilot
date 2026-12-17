# Rhythm calibration closeout

The app offers two session-level practice click modes. **Every beat** is the default. **Bar starts only** plays clicks on the saved bar grid. The choice persists with the session and can be checked on a song with an audible pickup or a known bar start.

| Experiment | Evidence | Decision |
|---|---|---|
| Switch tempo penalties locally using the beat model's peaks | Across 62 recordings, the switch activated on eight. It moved some click times but left beat and downbeat scores identical on every recording. | Park the switch. |
| Fill missed piano beats using note attacks | Across 13 piano excerpts, the rule recovered two beats and added 27 false clicks. Beat F1 fell from 84.88% to 83.21%. | Park automatic gap filling. |
| Choose a slower pulse using low-register attacks and changes in pitch content | Across 48 passages from 16 piano performances, the rule switched three times and removed 43 correct clicks and one false click. On three separately checked performances, beat F1 fell from 96.68% to 91.47%. | Park accent-based slowing. |

In Mozart Sonata No. 12, the slower-pulse rule kept all eight opening bar starts while dropping 16 correct beats inside the bars. Only one of the 48 piano passages met the predeclared criteria for a reliably slower beat. The three separate performances had no positive examples under those criteria. These results are based on piano openings and previously studied comparison material.

For manual QA, open a saved song, enable the practice click and listen in **Every beat** mode. Switch to **Bar starts only** and seek into the middle of a bar. The next click should occur at the next saved bar start. Save and reopen the session to check that it remembers the choice. If a passage feels off, note the song and timestamp and whether the pulse itself drifts or the accent lands on the wrong beat. That distinction can guide any future full-song evaluation.
