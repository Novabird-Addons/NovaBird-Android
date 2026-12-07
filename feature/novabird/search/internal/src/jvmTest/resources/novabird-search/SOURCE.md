# Herkunft

Unveränderte Kopie von `novabird-search/db/tests` aus dem NovaBird-Repository
(Branch `novabird-2.0`, Stand NovaBird 2.0 RC4 vom 07.12.2026 19:43, noch nicht committet: Weiterleitungen, Zitate und
Signatur, zusammengezogene Nummern, Rückfall „ein Wort weniger“, seltene Wörter, Suchhinweise; TEXT_NORM_VERSION 3).

Nicht hier ändern: Änderungen gehören in NovaBird-Search und werden dann neu kopiert
(Ordner `tests` ersetzen).

Nicht mitkopiert: `attach.test.js` und `fixtures/attach` (Anhang-Text liest nur der Desktop, `db/attach` gehört nicht zum
Kern).

Unter Android ungenutzt: `indexer/indexer.js` (hängt an der Thunderbird-API) und `db/adapter.js`
(Experiment-API). Den Adapter für Android liefert `NovaBirdBridge` in Kotlin plus `android-glue.js`.
