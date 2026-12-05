import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import test from "node:test";
import { lookupOffline, lookupWordOffline } from "../src/common/offline-dictionary.js";
import { installTestPack, packPayload, corpusPackPath, subsetPack } from "./support/pack.js";

test("lookup ranks whole inflections and distinguishes homophones by their own spellings", async () => {
  const path = corpusPackPath();
  const lines = await subsetPack(path, ["かかなかった", "くださいます", "とうた"]);
  await installTestPack(packPayload(lines), { contentRevision: "lookup-ranking", terms: lines.length - 1 });
  for (const [query, expected] of [
    ["かかなかった", "jmdict:1343950"], ["kakanakatta", "jmdict:1343950"],
    ["くださいます", "jmdict:1184280"], ["とうた", "jmdict:1448570"], ["touta", "jmdict:1448570"],
  ]) {
    assert.equal((await lookupOffline(query!, ["eng"], "https://shirabe.test"))?.entry, expected, query);
  }
});

test("explicit kana lookup prefers its grammatical word over a city sharing the reading", async () => {
  const path = corpusPackPath();
  const lines = await subsetPack(path, ["なら", "ならば", "奈良"]);
  await installTestPack(packPayload(lines), { contentRevision: "lookup-kana-grammar", terms: lines.length - 1 });
  for (const [query, expected] of [["なら", "jmdict:1009470"], ["ならば", "jmdict:1009470"], ["奈良", "jmdict:2827768"]]) {
    assert.equal((await lookupOffline(query!, ["eng"], "https://shirabe.test"))?.entry, expected, query);
  }
});

test("a marked homophone opens its commonest word and offers the others", async () => {
  const path = corpusPackPath();
  const lines = await subsetPack(path, ["きみ", "あめ", "います", "家", "行った"]);
  await installTestPack(packPayload(lines), { contentRevision: "word-ranking", terms: lines.length - 1 });
  const open = (surface: string, lemma: string, reading?: string) =>
    lookupWordOffline({ surface, lemma, ...(reading ? { reading } : {}) }, ["eng"], "https://shirabe.test");
  const kimi = await open("きみ", "きみ", "キミ");
  assert.equal(kimi.definition?.entry, "jmdict:1247250");
  assert.ok(kimi.alternatives.some((alternative) => alternative.entry === "jmdict:1182060"));
  const ame = await open("あめ", "あめ", "アメ");
  assert.equal(ame.definition?.entry, "jmdict:1171900");
  assert.ok(ame.alternatives.some((alternative) => alternative.entry === "jmdict:1153520"));
  assert.equal((await open("います", "居る")).definition?.entry, "jmdict:1577980");
  assert.equal((await open("家", "家", "イエ")).definition?.entry, "jmdict:1191730");
  assert.equal((await open("家", "家", "ウチ")).definition?.entry, "jmdict:1457730", "the occurrence's reading picks the word");
  assert.equal((await open("行った", "行く")).definition?.entry, "jmdict:1578850");
});
