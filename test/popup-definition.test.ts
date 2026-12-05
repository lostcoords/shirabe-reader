import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import test from "node:test";
import { lookupEntryOffline, lookupOffline, lookupWordOffline } from "../src/common/offline-dictionary.js";
import { installTerms, term } from "./support/pack.js";

// What a card shows once the word is known: a word Shirabe marked on the page
// (`lookupWordOffline`), or an entry the reader picked by its handle
// (`lookupEntryOffline`), answered from the installed pack.

const HOST = "https://shirabe.test";

test("a marked inflected word opens its lemma, never a word its surface happens to spell", async () => {
  await installTerms([
    term("jmdict:do", "する", null, "する", "to do", true, "vs-i"),
    term("jmdict:under", "下", "下", "した", "below"),
  ]);
  const { definition } = await lookupWordOffline({ surface: "した", lemma: "する", reading: "シタ" }, ["eng"], HOST);
  assert.equal(definition?.entry, "jmdict:do");
  const plain = await lookupWordOffline({ surface: "した", lemma: "した", reading: "シタ" }, ["eng"], HOST);
  assert.equal(plain.definition?.entry, "jmdict:under", "a word that is its own lemma is looked up as written");
});

test("a marked word opens the entry read the way this occurrence reads, with the others beside it", async () => {
  const side = JSON.parse(term("jmdict:side", "方", "方", "ほう", "direction"));
  const person = JSON.parse(term("jmdict:person", "方", "方", "かた", "person"));
  await installTerms([JSON.stringify(person), JSON.stringify(side)]);
  for (const [reading, entry, other] of [["ホウ", "jmdict:side", "jmdict:person"], ["カタ", "jmdict:person", "jmdict:side"]] as const) {
    const { definition, alternatives } = await lookupWordOffline({ surface: "方", lemma: "方", reading }, ["eng"], HOST);
    assert.equal(definition?.entry, entry, reading);
    assert.deepEqual(alternatives.map((alternative) => alternative.entry), [entry, other], reading);
  }
});

test("the entry Shirabe named for a marked word leads its card, ahead of the pack's own ranking", async () => {
  const side = JSON.parse(term("jmdict:side", "方", "方", "ほう", "direction"));
  const person = JSON.parse(term("jmdict:person", "方", "方", "かた", "person"));
  await installTerms([JSON.stringify(side), JSON.stringify(person)]);
  const named = await lookupWordOffline({ surface: "方", lemma: "方", reading: "ホウ", entry: "jmdict:person" }, ["eng"], HOST);
  assert.equal(named.definition?.entry, "jmdict:person", "the website's entry, though this occurrence reads ほう");
  assert.deepEqual(named.alternatives.map((alternative) => alternative.entry), ["jmdict:person", "jmdict:side"]);
  const absent = await lookupWordOffline({ surface: "方", lemma: "方", reading: "ホウ", entry: "jmdict:elsewhere" }, ["eng"], HOST);
  assert.equal(absent.definition?.entry, "jmdict:side", "an entry the pack lacks leaves the pack's own answer");
});

test("a marked word the pack does not spell by its lemma is reduced from its surface", async () => {
  await installTerms([term("jmdict:eat", "食べる", "食べる", "たべる", "to eat", true, "v1")]);
  const { definition, alternatives } = await lookupWordOffline({ surface: "食べた", lemma: "喰べる" }, ["eng"], HOST);
  assert.equal(definition?.entry, "jmdict:eat");
  assert.deepEqual(definition?.inflection, ["past"]);
  assert.deepEqual(alternatives.map((alternative) => alternative.entry), ["jmdict:eat"]);
  const missing = await lookupWordOffline({ surface: "ぬぬ", lemma: "ぬぬ" }, ["eng"], HOST);
  assert.deepEqual(missing, { definition: null, alternatives: [] });
});

test("a kana occurrence keeps its reading while the popup uses the dictionary heading", async () => {
  const tomorrow = JSON.parse(term("jmdict:tomorrow", "明日", "明日", "あした", "tomorrow", true, "n"));
  tomorrow.readings.push({ text: "あす", kind: "kana" }, { text: "みょうにち", kind: "kana" });
  tomorrow.expressions.push(...tomorrow.readings.map(({ text }: { text: string }) => ({ text, script: "kana", common: true, tags: [] })));
  await installTerms([JSON.stringify(tomorrow)]);
  for (const reading of ["あした", "あす", "みょうにち"]) {
    for (const popup of [await lookupOffline(reading, ["eng"], HOST),
      await lookupEntryOffline("jmdict:tomorrow", reading, ["eng"], HOST)]) {
      assert.equal(popup?.entry, "jmdict:tomorrow");
      assert.equal(popup?.headword, "明日");
      assert.equal(popup?.reading, "あした");
      assert.equal(popup?.sourceForm, reading);
    }
  }
});

test("a kana popup keeps the occurrence separately from the dictionary heading", async () => {
  const word = JSON.parse(term("jmdict:bridge", "橋", "橋", "はし", "bridge", true, "n"));
  word.expressions.push({ text: "はし", script: "kana", common: true, tags: [] });
  await installTerms([JSON.stringify(word)]);
  const popup = await lookupEntryOffline("jmdict:bridge", "はし", ["eng"], HOST);
  assert.equal(popup?.headword, "橋");
  assert.equal(popup?.baseForm, "橋");
  assert.equal(popup?.reading, "はし");
  assert.equal(popup?.sourceForm, "はし");
  assert.equal(popup?.entry, "jmdict:bridge");
});

test("a lexical imperative explains its referenced verb without replacing the selected entry", async () => {
  const please = JSON.parse(term("jmdict:please", "ください", "下さい", "ください", "please give me", true, "exp"));
  please.senses[0].xrefs = [{ kind: "related", text: "下さる", reading: "くださる" }];
  const give = term("jmdict:give", "下さる", "下さる", "くださる", "give", true, "v5aru");
  await installTerms([JSON.stringify(please), give]);
  for (const surface of ["下さい", "ください"]) {
    const popup = await lookupEntryOffline("jmdict:please", surface, ["eng"], HOST);
    assert.equal(popup?.entry, "jmdict:please");
    assert.equal(popup?.reading, "ください");
    assert.equal(popup?.baseForm, "ください");
    assert.equal(popup?.baseReading ?? popup?.reading, "ください");
    assert.deepEqual(popup?.inflection, ["imperative"]);
    assert.equal(popup?.inflectionBase, surface === "下さい" ? "下さる" : "くださる");
  }
  please.senses[0].xrefs[0].reading = "おろさる";
  await installTerms([JSON.stringify(please), give]);
  assert.equal((await lookupEntryOffline("jmdict:please", "下さい", ["eng"], HOST))?.inflectionBase, undefined);
  please.senses[0].xrefs = [];
  await installTerms([JSON.stringify(please), give]);
  assert.equal((await lookupEntryOffline("jmdict:please", "下さい", ["eng"], HOST))?.inflectionBase, undefined);
});

test("an inflected popup keeps the dictionary reading", async () => {
  const cases = [
    ["eat", "食べる", "たべる", "v1", "食べました"],
    ["go", "行く", "いく", "v5k-s", "行った"],
    ["come-negative", "来る", "くる", "vk", "来ない"],
    ["study", "勉強する", "べんきょうする", "vs-i", "勉強した"],
    ["high", "高い", "たかい", "adj-i", "高くなかった"],
    ["say-honorific", "仰る", "おっしゃる", "v5aru", "仰います"],
  ] as const;
  for (const [id, base, reading, pos, surface] of cases) {
    await installTerms([term(`jmdict:${id}`, base, base, reading, id, true, pos)]);
    const popup = await lookupEntryOffline(`jmdict:${id}`, surface, ["eng"], HOST);
    assert.equal(popup?.reading, reading, surface);
    assert.equal(popup?.sourceForm, surface, surface);
  }
});

test("a lexical adverb does not inherit a rare adjective explanation", async () => {
  await installTerms([
    term("jmdict:entirely", "全く", "全く", "まったく", "entirely", true, "adv"),
    term("jmdict:complete", "全い", "全い", "まったい", "complete", false, "adj-i"),
  ]);
  for (const popup of [await lookupOffline("全く", ["eng"], HOST),
    await lookupEntryOffline("jmdict:entirely", "全く", ["eng"], HOST)]) {
    assert.equal(popup?.entry, "jmdict:entirely");
    assert.deepEqual(popup?.inflection, []);
    assert.equal(popup?.inflectionBase, undefined);
    assert.equal(popup?.baseForm, "全く");
  }
});

test("a lexical adjective adverb explains its adjective only when the inflected reading agrees", async () => {
  const adverb = JSON.parse(term("jmdict:well", "上手く", "上手く", "うまく", "well", false, "adv"));
  adverb.expressions.push({ text: "甘く", script: "kanji", common: false, tags: [] });
  adverb.senses[0].misc = ["uk"];
  adverb.frequencies = [{ source: "jiten-global", text: "上手く", reading: "うまく", rank: 285081 }];
  const skilled = JSON.parse(term("jmdict:skilled", "上手い", "上手い", "うまい", "skilled", true, "adj-i"));
  skilled.frequencies = [{ source: "jiten-global", text: "上手い", reading: "うまい", rank: 3224 }];
  const sweet = JSON.parse(term("jmdict:sweet", "甘い", "甘い", "あまい", "sweet", true, "adj-i"));
  await installTerms([adverb, skilled, sweet].map((row) => JSON.stringify(row)));
  const popup = await lookupEntryOffline("jmdict:well", "上手く", ["eng"], HOST);
  assert.equal(popup?.reading, "うまく");
  assert.equal(popup?.entry, "jmdict:well");
  assert.deepEqual(popup?.inflection, ["adverbial (〜く)"]);
  assert.equal(popup?.inflectionBase, "上手い");
  assert.equal(popup?.baseForm, "上手く");
  assert.equal((await lookupEntryOffline("jmdict:well", "甘く", ["eng"], HOST))?.inflectionBase, undefined);
});

test("上手く marked with lemma 上手い opens the adverb Shirabe named, not the adjective its lemma spells", async () => {
  const adverb = JSON.parse(term("jmdict:well", "上手く", "上手く", "うまく", "well", false, "adv"));
  const skilled = JSON.parse(term("jmdict:skilled", "上手い", "上手い", "うまい", "skilled", true, "adj-i"));
  await installTerms([adverb, skilled].map((row) => JSON.stringify(row)));
  const word = { surface: "上手く", lemma: "上手い", reading: "ウマク" };
  assert.equal((await lookupWordOffline(word, ["eng"], HOST)).definition?.entry, "jmdict:skilled", "by its lemma alone");
  const named = await lookupWordOffline({ ...word, entry: "jmdict:well" }, ["eng"], HOST);
  assert.equal(named.definition?.entry, "jmdict:well");
  assert.deepEqual(named.alternatives.map((alternative) => alternative.entry), ["jmdict:well", "jmdict:skilled"]);
});
