// NovaBird für Android: Verbindung zwischen dem Suchkern (novabird-search/src, unverändert) und Kotlin.
//
// Kotlin stellt drei synchrone Funktionen bereit, alle Werte als JSON-Text:
//   __nbExecute(h, sql, paramsJson)  -> Zahl geänderter Zeilen (h: Datenbank, 0 = Index)
//   __nbSelect(h, sql, paramsJson)   -> JSON [[wert, …], …] (Zeilen als Arrays, wie better-sqlite3 raw())
//   __nbBatch(h, statementsJson)     -> eine Transaktion, statementsJson = [[sql, params], …]
// Daraus entsteht hier der Adapter mit execute/select/batch nach dem Muster von db/adapter.js.

import "./polyfills.js";
import * as core from "../novabird-search/src/search.js";
import { toRecord, textFromParts, attachmentsFromParts } from "../novabird-search/src/indexer/record.js";
import { cleanBody } from "../novabird-search/src/text/clean.js";
import { TEXT_NORM_VERSION } from "../novabird-search/src/util/normalize.js";

export function createAndroidAdapter(handle = 0) {
  return {
    kind: "android",
    async execute(sql, params = []) {
      return __nbExecute(handle, sql, JSON.stringify(params ?? []));
    },
    async select(sql, params = [], columns) {
      if (!Array.isArray(columns) || !columns.length) {
        throw new Error("select() braucht eine Spaltenliste");
      }
      const rows = JSON.parse(__nbSelect(handle, sql, JSON.stringify(params ?? [])));
      return rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i]])));
    },
    async batch(statements) {
      __nbBatch(handle, JSON.stringify(statements.map(({ sql, params }) => [sql, params ?? []])));
    },
  };
}

const db = createAndroidAdapter();
let caps = null;
let authorIndexTried = false; // ensureAuthorIndex: nach einem Fehlschlag nicht bei jedem Indexlauf erneut

const options = (o) => ({ ...o, now: o.now == null ? undefined : new Date(o.now) });

/**
 * Antwort einer Suche für Kotlin. bestIds: die ersten bestIds.length Zeilen sind die besten Treffer (sort "best");
 * relevant: die besten 100 nach Relevanz mit bm25-Wert, damit Kotlin Bedeutungstreffer nach denselben Regeln einmischt.
 */
const searchResult = (r) =>
  JSON.stringify({
    query: r.query,
    chips: r.chips,
    rows: r.rows,
    empty: r.empty,
    suggest: r.suggest,
    bestIds: r.bestIds ?? [],
    relevant: r.relevant ?? [],
    more: r.more === true,
    age: r.age ?? {},
    partial: r.partial ?? null,
  });

// textWithoutChip: längere Anfragen und längere Wortstücke werden nicht durchprobiert
const CHIP_TEXT_MAX_WORDS = 30;
const CHIP_TEXT_MAX_WINDOW = 6;

/** Schnittstelle für Kotlin. Ein- und Ausgaben als JSON-Text. */
globalThis.NovaBird = {
  core,
  db,
  async migrate() {
    caps = await core.migrate(db);
    // eigene Wortliste (vocab_words, auch seltene Wörter): gilt, sobald sie einmal gebaut ist (wie background.js am PC)
    caps = { ...caps, vocabWords: caps.ftsMode !== "fts4" && (await core.vocabWordsBuiltAt(db).catch(() => 0)) > 0 };
    return JSON.stringify(caps);
  },
  /**
   * Textnormalisierung des Index wie am PC (meta text_norm, TEXT_NORM_VERSION): weicht sie ab, passen die alten Einträge
   * nicht mehr. Dann werden die Fingerabdrücke in nb_android_messages geleert, der Indexer liest jede Mail einmal neu ein
   * (die Zuordnung zu K-9 bleibt, Treffer öffnen sich währenddessen weiter). Antwort: true = neu einlesen.
   */
  async checkTextNorm() {
    const rows = await db.select("SELECT value FROM meta WHERE key = 'text_norm'", [], ["value"]);
    if (String(rows[0]?.value ?? "") === String(TEXT_NORM_VERSION)) return "false";
    await db.batch([
      { sql: "UPDATE nb_android_messages SET fingerprint = ''", params: [] },
      { sql: "INSERT OR REPLACE INTO meta(key, value) VALUES ('text_norm', ?)", params: [String(TEXT_NORM_VERSION)] },
    ]);
    return "true";
  },
  /**
   * Eigene Wortliste (vocab_words) für Wortmitte und Tippfehler auffrischen, wie refreshVocab am PC: nur wenn Mails dazukamen
   * oder wegfielen (max(id)/count), oder mit force nach vielen geänderten Mails (Neueinlesen). Antwort: true = aufgefrischt.
   */
  async refreshVocabWords(force) {
    if (caps.ftsMode === "fts4") return "false";
    const [r] = await db.select("SELECT max(id) AS m, count(*) AS c FROM messages", [], ["m", "c"]);
    const mark = `${r?.m ?? 0}/${r?.c ?? 0}`;
    const [have] = await db.select("SELECT value FROM meta WHERE key = 'vocab_words_mark'", [], ["value"]);
    if (caps.vocabWords && force !== "true" && mark === String(have?.value ?? "")) return "false";
    await core.refreshVocabWords(db);
    await db.execute("INSERT OR REPLACE INTO meta(key, value) VALUES ('vocab_words_mark', ?)", [mark]);
    caps = { ...caps, vocabWords: true };
    return "true";
  },
  /**
   * Schmaler Index der Absendernamen (von:name, Namensauflösung): migrate() legt ihn nur bei leerem Index an, einen
   * bestehenden Index ergänzt Kotlin nach dem Indexlauf im Hintergrund (wie der Leerlauf am PC). Ein Versuch je Start
   * der Engine: scheitert er, sucht die Suche wie bisher über die Tabelle. Antwort: true = vorhanden.
   */
  async ensureAuthorIndex() {
    if (!caps.authorIndex && !authorIndexTried) {
      authorIndexTried = true;
      caps = { ...caps, authorIndex: await core.createAuthorIndex(db) };
    }
    return JSON.stringify(caps.authorIndex);
  },
  async search(input, optionsJson) {
    const o = options(JSON.parse(optionsJson));
    const r = await core.search(db, caps, String(input), o);
    return searchResult(r);
  },
  async searchWithoutChip(queryJson, chipId, optionsJson) {
    const q = core.removeChip(JSON.parse(queryJson), chipId);
    const r = await core.search(db, caps, q, options(JSON.parse(optionsJson)));
    return searchResult(r);
  },
  /**
   * „Beste zuerst“ mit Bedeutungstreffern wie semanticAugment am PC: fuseBest(relevant, sem), dann bestThenDate mit
   * allen angezeigten Treffern. relevant: aus der Suche; sem: [{ header_msg_id, score (Kosinus) }]; all: angezeigte
   * Treffer [{ header_msg_id, date, i }]; age: aus der Suche (Abwertung älterer Mails, auch für sem, daher mit date).
   * Antwort: { rows, bestIds } (rows: Zeilen aus relevant/sem/all).
   */
  async fuseBestThenDate(relevantJson, semJson, allJson, optionsJson, ageJson) {
    const o = options(JSON.parse(optionsJson));
    const now = o.now ? +o.now : Date.now();
    const best = core.fuseBest(JSON.parse(relevantJson), JSON.parse(semJson), { now, age: JSON.parse(ageJson ?? "{}") });
    return JSON.stringify(core.bestThenDate(best, JSON.parse(allJson)));
  },
  /**
   * Sortierung „Relevanz“: Bedeutungstreffer [{ header_msg_id, score (Kosinus), date }] nach Ähnlichkeit mit derselben
   * Abwertung älterer Mails wie die Worttreffer (wie die Suchleiste am PC vor der Fusion). Antwort: Message-IDs.
   */
  async sortSemByAge(semJson, optionsJson, ageJson) {
    const o = options(JSON.parse(optionsJson));
    const now = o.now ? +o.now : Date.now();
    const sorted = core.sortSemByAge(JSON.parse(semJson), { now, age: JSON.parse(ageJson ?? "{}") });
    return JSON.stringify(sorted.map((r) => r.header_msg_id));
  },
  /**
   * Suchtext ohne die Wörter, aus denen der Chip chipId entstand (nur Android; der Kern merkt sich keine Textstellen):
   * das kürzeste zusammenhängende Wortstück, ohne das der Text genau die übrigen Chips ergibt, dann nach links um
   * Wörter erweitert, die keinen Chip tragen („von“ bei „von Jonas“; nach rechts nicht: „mit“ in „mit PDF“ ist
   * entbehrlich, gehört aber zum nächsten Chip).
   * Antwort: der neue Text oder null (kein solches Stück; der Text bleibt dann, wie er ist).
   */
  async textWithoutChip(input, queryJson, chipId, optionsJson) {
    const o = options(JSON.parse(optionsJson));
    const lang = o.langs?.[0];
    const key = (q) => JSON.stringify(core.toChips(q, lang).map((c) => [c.kind, c.label]));
    const want = key(core.removeChip(JSON.parse(queryJson), chipId));
    const words = String(input).trim().split(/\s+/).filter(Boolean);
    if (!words.length || words.length > CHIP_TEXT_MAX_WORDS) return "null";
    const without = (start, end) => [...words.slice(0, start), ...words.slice(end)].join(" ");
    const matches = async (start, end) => {
      const parsed = core.parseQuery(without(start, end), { now: o.now, langs: o.langs, dateOrder: o.dateOrder });
      return key(await core.resolvePeople(db, parsed, { ...o, authorIndex: caps.authorIndex })) === want;
    };
    for (let size = 1; size <= Math.min(CHIP_TEXT_MAX_WINDOW, words.length); size++) {
      for (let start = 0; start + size <= words.length; start++) {
        let end = start + size;
        if (!(await matches(start, end))) continue;
        while (start > 0 && (await matches(start - 1, end))) start--;
        return JSON.stringify(without(start, end));
      }
    }
    return "null";
  },
  /**
   * Bedeutungs-Treffer (ids: Message-IDs) nach den Filtern der Anfrage wie am PC (core.filterIds): Personen, Zeitraum,
   * Anhang, Status, Schlagwort, Ordner, ohne Suchwörter und Wort-Ausschlüsse.
   * Antwort: die erlaubten Message-IDs (alle, wenn die Anfrage keine Bedingung hat).
   */
  async filterIds(queryJson, idsJson, optionsJson) {
    const ids = JSON.parse(idsJson);
    if (!ids.length) return "[]";
    const allowed = await core.filterIds(db, caps, JSON.parse(queryJson), ids, options(JSON.parse(optionsJson)));
    return JSON.stringify(allowed ? ids.filter((id) => allowed.has(id)) : ids);
  },
  /**
   * items: [{ header, part, refs }] (part wie messages.getFull) -> Datensätze wie indexer/indexer.js, dann in den Index.
   * Antwort: [{ id, subject, body }] je Datensatz für die Vektoren (Betreff und eigener Text der Mail, cleanBody wie textOf
   * in semantic/main.js, ohne Weitergeleitetes; body gekürzt, Kotlin kürzt genau wie clip()).
   */
  async upsert(itemsJson, now) {
    const items = JSON.parse(itemsJson);
    const contents = items.map((it) => textFromParts(it.part));
    const records = items.map((it, i) =>
      toRecord(it.header, { content: contents[i], attachments: attachmentsFromParts(it.part), refs: it.refs }),
    );
    await core.repository.upsertMessages(db, caps, records, Number(now));
    return JSON.stringify(
      records.map((r, i) => ({ id: r.headerMessageId, subject: r.subject, body: cleanBody(contents[i]).slice(0, 1300) })),
    );
  },
  /** keys: [{ headerMessageId, folderId }] */
  async remove(keysJson) {
    const keys = JSON.parse(keysJson);
    await core.repository.deleteMessages(db, caps, keys);
    return keys.length;
  },
  async deleteFolder(folderId) {
    await core.repository.deleteFolder(db, caps, folderId);
  },
};
