import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { deinflect, displayInflections, inflectionLabel, matchesPos, posConditionFlags, wordClasses } from "../src/common/deinflect.js";
import irregularData from "../src/common/resources/irregular-forms.json" with { type: "json" };
import irregularCases from "./fixtures/irregular-parity.json";

// Deliberately NOT driven by Shirabe's test/tokenizer_eval/deinflection.yml,
// though at a glance the two look like the same table. That corpus asserts the hint the
// website renders under the search bar (Inflection.resolve), which is gated by
// whether the surface is its own headword: it holds `見れる → no hint at all`,
// because JMdict lists 見れる. This file asserts the raw rule chain, where 見れる
// deinflects to 見る and must keep doing so, or the popup stops opening on it.
// The same word, two answers, both correct: one corpus could only hold one.

const forms = (text: string) => deinflect(text).map((candidate) => candidate.term);

// daidai's own candidates for every surface of its outside references, with
// the irregular classes each matches, from script/deinflection-parity.rb.
// Reader merges two candidates that differ only in class (来た reaches 来る as
// v1 and as vk), so daidai's are merged the same way.
test("the rule engine reaches exactly daidai's candidates", () => {
  type Found = [term: string, inflections: string[], wordClasses: string[], baseSurface: string, accepted: string[]];
  const parity = JSON.parse(gunzipSync(readFileSync("test/fixtures/deinflection-parity.json.gz")).toString()) as Record<string, Found[]>;
  const codes = [...Object.keys(irregularData.regular), "vs-c"];
  const merged = (found: Found[]) => {
    const byKey = new Map<string, Set<string>>();
    for (const [term, inflections, classes, base, accepted] of found) {
      const key = `${term} [${inflections.join(", ")}] ${base}`;
      byKey.set(key, new Set([...byKey.get(key) ?? [], ...classes, ...accepted.map((code) => `matches ${code}`)]));
    }
    return new Map([...byKey].map(([key, classes]) => [key, [...classes].sort().join(" ")]));
  };
  const mismatches: string[] = [];
  for (const [surface, found] of Object.entries(parity)) {
    const daidai = merged(found);
    const reader = merged(deinflect(surface).map((form) =>
      [form.term, form.inflections, wordClasses(form.conditions), form.baseSurface, codes.filter((code) => matchesPos(form, [code]))]));
    for (const [key, classes] of daidai) {
      if (reader.get(key) !== classes) mismatches.push(`${surface}: daidai ${key} (${classes}), Reader ${reader.has(key) ? `(${reader.get(key)})` : "none"}`);
    }
    for (const [key, classes] of reader) {
      if (!daidai.has(key)) mismatches.push(`${surface}: Reader only ${key} (${classes})`);
    }
  }
  assert.deepEqual(mismatches, [], "after a daidai release, rerun ruby script/deinflection-parity.rb <daidai checkout>");
});

test("na adjective adverbials retain their class in direct and contextual lookup", () => {
  for (const contextual of [false, true]) {
    for (const surface of ["静かに", "確かに", "上手に"]) {
      const candidate = deinflect(surface, { contextual }).find((form) => form.term === surface.slice(0, -1) && matchesPos(form, ["adj-na"]));
      assert.ok(candidate, surface);
      assert.deepEqual(candidate.inflections, ["adverbial"]);
      assert.equal(matchesPos(candidate, ["n"]), false);
      assert.equal(matchesPos(candidate, ["cop"]), false);
    }
  }
});

test("de is a te-form of the copula, not of the past auxiliary", () => {
  for (const contextual of [false, true]) {
    const candidates = deinflect("で", { contextual }).filter((candidate) => candidate.term === "だ");
    assert.ok(candidates.some((candidate) => matchesPos(candidate, ["cop"]) && candidate.inflections.join() === "-て"));
    assert.ok(!candidates.some((candidate) => matchesPos(candidate, ["aux-v"])));
    assert.ok(!candidates.some((candidate) => matchesPos(candidate, ["v5r"])));
  }
});

test("contextual permission keeps the copula and following predicate separate", () => {
  for (const surface of ["でもいい", "じゃなくてもいい"]) {
    assert.ok(deinflect(surface).some((candidate) => candidate.term === "だ" && matchesPos(candidate, ["cop"])), surface);
    assert.ok(!deinflect(surface, { contextual: true }).some((candidate) => candidate.term === "だ" && matchesPos(candidate, ["cop"])), surface);
  }
  for (const surface of ["食べてもいい", "食べなくてもいい"]) {
    assert.ok(deinflect(surface, { contextual: true }).some((candidate) => candidate.term === "食べる" && matchesPos(candidate, ["v1"])), surface);
  }
  assert.ok(deinflect("で", { contextual: true }).some((candidate) => candidate.term === "だ" && matchesPos(candidate, ["cop"])));
});

test("contextual deinflection retains copulas but leaves nominal predicates as separate words", () => {
  for (const [surface, base, pos] of [["だった", "だ", "cop"], ["でした", "です", "cop"], ["しました", "する", "vs-i"]]) {
    assert.ok(deinflect(surface!, { contextual: true }).some((candidate) => candidate.term === base && matchesPos(candidate, [pos!])), surface);
  }
  for (const [surface, base, pos] of [["勉強しました", "勉強", "vs"], ["静かだった", "静か", "adj-na"], ["猫だった", "猫", "n"]]) {
    assert.ok(deinflect(surface!).some((candidate) => candidate.term === base && matchesPos(candidate, [pos!])), surface);
    assert.ok(!deinflect(surface!, { contextual: true }).some((candidate) => candidate.term === base && matchesPos(candidate, [pos!])), surface);
  }
});

test("irregular class decisions match Daidai across proper and regularized paradigms", () => {
  const mismatches = irregularCases.filter(({ surface, base, pos, accepted }) =>
    deinflect(surface).some((candidate) => candidate.term === base && matchesPos(candidate, [pos])) !== accepted)
    .map(({ surface, base, pos, accepted }) => `${surface} → ${base} (${pos}): daidai ${accepted}`);
  assert.deepEqual(mismatches, []);
});

test("irregular dictionary classes reject regularized forms without rejecting their real forms", () => {
  for (const [surface, base, pos] of [
    ["行いた", "行く", "v5k-s"], ["問った", "問う", "v5u-s"],
    ["あらない", "ある", "v5r-i"], ["くださります", "くださる", "v5aru"],
    ["行いていなかった", "行く", "v5k-s"],
  ]) {
    const candidates = deinflect(surface!).filter((candidate) => candidate.term === base);
    assert.ok(candidates.length, surface);
    assert.ok(!candidates.some((candidate) => matchesPos(candidate, [pos!])), surface);
  }
  for (const [surface, base, pos] of [
    ["行った", "行く", "v5k-s"], ["問うた", "問う", "v5u-s"],
    ["くださいます", "くださる", "v5aru"], ["下さいます", "下さる", "v5aru"],
    ["行っていなかった", "行く", "v5k-s"],
  ]) {
    assert.ok(deinflect(surface!).some((candidate) => candidate.term === base && matchesPos(candidate, [pos!])), surface);
  }
});

test("nominal and suru bases retain the grammatical class accepted by the dictionary", () => {
  const cases = [
    ["勉強しました", "勉強", "vs"],
    ["静かだった", "静か", "adj-na"],
    ["猫だった", "猫", "n"],
    ["静かなら", "静か", "adj-na"],
    ["でした", "です", "cop"],
    ["しましたり", "する", "vs-i"],
  ];
  for (const [surface, lemma, pos] of cases) {
    assert.ok(deinflect(surface!).some((candidate) =>
      candidate.term === lemma && candidate.dictionaryForm && (candidate.conditions & posConditionFlags([pos!])) !== 0),
    `${surface} → ${lemma} (${pos})`);
  }
  assert.ok(!deinflect("静かだった").some((candidate) =>
    candidate.term === "静か" && (candidate.conditions & posConditionFlags(["v5k"])) !== 0));
  assert.ok(!forms("でした").includes(""));
});

test("deinflects nested ichidan causative passive negative past", () => {
  assert.ok(forms("食べさせられなかった").includes("食べる"));
});

test("deinflects godan polite and past forms", () => {
  assert.ok(forms("読みました").includes("読む"));
  assert.ok(forms("書いた").includes("書く"));
});

test("deinflects i-adjective negative", () => {
  assert.ok(forms("高くない").includes("高い"));
  assert.ok(forms("高くなかった").includes("高い"));
});

test("deinflects progressive, potential, passive, and polite-negative godan forms", () => {
  assert.ok(forms("書いている").includes("書く"));
  assert.ok(forms("読める").includes("読む"));
  assert.ok(forms("読まれる").includes("読む"));
  assert.ok(forms("読みませんでした").includes("読む"));
});

test("deinflects ら抜き potential forms to their dictionary form", () => {
  assert.ok(forms("食べれる").includes("食べる")); // ichidan ら抜き
  assert.ok(forms("見れる").includes("見る"));
  assert.ok(forms("来れる").includes("来る")); // kuru ら抜き
});

test("deinflects suru and kuru irregular forms", () => {
  assert.ok(forms("勉強していた").includes("勉強する"));
  assert.ok(forms("勉強できる").includes("勉強する"));
  assert.ok(forms("持ってきました").includes("持ってくる"));
});

test("deinflects the negative te-form 〜ないで (daidai extension beyond Yomitan)", () => {
  assert.ok(forms("食べないで").includes("食べる")); // ichidan
  assert.ok(forms("行かないで").includes("行く")); // godan
  assert.ok(forms("読まないで").includes("読む"));
});

// Chains and their names must match daidai's, because the website renders those
// labels (tokens_helper.rb → Daidai.deinflect): the same word has to read the
// same way in the popup and on the page. Expectations are daidai's own test
// cases (test/deinflector_test.rb), through its LABELS map.
const chain = (surface: string, lemma: string) =>
  deinflect(surface).find((candidate) => candidate.term === lemma)?.inflections.map(inflectionLabel);

test("popup labels match the website without changing the underlying derivation", () => {
  assert.deepEqual(displayInflections(chain("上手く", "上手い")!), ["adverbial (〜く)"]);
  assert.deepEqual(displayInflections(chain("静かに", "静か")!), ["adverbial (〜に)"]);
  assert.deepEqual(displayInflections(chain("行かなければならない", "行く")!), ["obligation (must)"]);
  assert.deepEqual(displayInflections(chain("食べてはいけない", "食べる")!), ["prohibition (must not)"]);
  assert.deepEqual(displayInflections(chain("食べました", "食べる")!), ["past", "polite"]);
  assert.deepEqual(displayInflections(["unknown rule"]), ["unknown rule"]);
});

test("inflection chains match daidai's, so labels read the same as the website", () => {
  assert.deepEqual(chain("食べてる", "食べる"), ["ongoing or resulting state (-teiru)", "te-form"]);
  assert.deepEqual(chain("食べている", "食べる"), ["ongoing or resulting state (-teiru)", "te-form"]);
  assert.deepEqual(chain("食べました", "食べる"), ["past", "polite"]);
  assert.deepEqual(chain("食べさせられた", "食べる"), ["past", "potential / passive", "causative"]);
});

// The obligation / prohibition constructions (daidai 0.2.3). Each strips only
// its helper and hands the rest to a rule that already existed, so the chain
// shows the whole derivation rather than one opaque step. Chains are pinned
// because the popup and the website must name the same grammar.
test("deinflects the obligation construction to its verb", () => {
  assert.deepEqual(chain("行かなければならない", "行く"), ["obligation (must)", "conditional (-ba)", "negative"]);
  assert.deepEqual(chain("行かなくてはいけない", "行く"), ["obligation (must)", "negative"]);
  assert.deepEqual(chain("行かないといけない", "行く"), ["obligation (must)", "negative"]);
  assert.deepEqual(chain("行かねばならない", "行く"), ["obligation (must)", "negative conditional (-neba)"]);
});

// The helper can be dropped entirely and it still reads as an obligation.
test("deinflects an obligation with its helper left off", () => {
  assert.ok(forms("行かなくちゃ").includes("行く"));
  assert.ok(forms("行かなきゃならない").includes("行く"));
});

// Prohibition leaves the verb un-negated, which is what makes it the opposite.
test("deinflects the prohibition construction to its verb", () => {
  assert.deepEqual(chain("食べてはいけない", "食べる"), ["prohibition (must not)", "te-form"]);
  assert.deepEqual(chain("読んではいけない", "読む"), ["prohibition (must not)", "te-form"]);
  assert.ok(forms("遊んじゃだめ").includes("遊ぶ"));
});

test("obligation and prohibition are labelled as the opposites they are", () => {
  assert.equal(inflectionLabel("obligation"), "obligation (must)");
  assert.equal(inflectionLabel("prohibition"), "prohibition (must not)");
});


// The four-part set learners meet together. なくてもいい contains てもいい, so the
// negated reading has to come out shorter or the wrong one wins: daidai lands it
// straight on ない for exactly that reason.
test("deinflects permission and exemption", () => {
  assert.deepEqual(chain("行ってもいい", "行く"), ["permission (may)", "te-form"]);
  assert.deepEqual(chain("行かなくてもいい", "行く"), ["exemption (need not)", "negative"]);
  assert.ok(forms("食べてもかまわない").includes("食べる"));
});

// The rest of the て-auxiliary family, alongside -おく and -しまう. conditionsIn is
// the auxiliary's own class, so it may conjugate and still reach the verb.
test("deinflects the remaining te-auxiliaries", () => {
  assert.deepEqual(chain("読んでみる", "読む"), ["attempt (-temiru)", "te-form"]);
  assert.deepEqual(chain("置いてある", "置く"), ["resultant state (-tearu)", "te-form"]);
  assert.ok(forms("増えていく").includes("増える"));
  assert.ok(forms("増えてくる").includes("増える"));
  assert.deepEqual(chain("読んでみた", "読む"), ["past", "attempt (-temiru)", "te-form"]);
});

test("deinflects renyoukei suffixes and べき", () => {
  assert.deepEqual(chain("食べながら", "食べる"), ["simultaneous (-nagara)"]);
  assert.deepEqual(chain("読みやすい", "読む"), ["easy to (-yasui)"]);
  assert.deepEqual(chain("読みにくい", "読む"), ["hard to (-nikui)"]);
  assert.deepEqual(chain("行くべき", "行く"), ["should (-beki)"]);
  assert.ok(forms("すべき").includes("する"));
});

test("deinflects aspectual compound verbs", () => {
  assert.deepEqual(chain("読み始める", "読む"), ["begin (-hajimeru)"]);
  assert.ok(forms("読み続ける").includes("読む"));
  assert.ok(forms("読み終わる").includes("読む"));
});

// The benefactives: who the action is done for.
test("deinflects the benefactives", () => {
  assert.deepEqual(chain("読んであげる", "読む"), ["doing for someone (-teageru)", "te-form"]);
  assert.deepEqual(chain("読んでくれる", "読む"), ["done for me (-tekureru)", "te-form"]);
  assert.deepEqual(chain("読んでもらう", "読む"), ["having someone do (-temorau)", "te-form"]);
  assert.ok(forms("教えていただく").includes("教える"));
  assert.ok(forms("書いてくださる").includes("書く"));
});


// The commonest polite request there is; ください is くださる's irregular imperative.
test("deinflects the polite request and further renyoukei suffixes", () => {
  assert.deepEqual(chain("読んでください", "読む"), ["polite request (-tekudasai)", "te-form"]);
  assert.ok(forms("来てください").includes("来る"));
  assert.deepEqual(chain("忘れがち", "忘れる"), ["tends to (-gachi)"]);
  assert.deepEqual(chain("分かりかねる", "分かる"), ["unable to (-kaneru)"]);
  assert.ok(forms("出しっぱなし").includes("出す"));
});

// 〜だす, 〜なおす and 〜きる lexicalise and the dictionary already carries them
// (見直す is "to review"; every 〜だす compound checked is a JMdict entry). A rule
// would win nothing there while 出す as a main verb is everywhere: it read 外に出す
// as に出す. They stay the dictionary's job.
test("lexicalised compounds are left to the dictionary", () => {
  assert.ok(!forms("見直す").includes("見る"));
  assert.ok(!forms("読み直す").includes("読む"));
  assert.ok(!forms("泣き出す").includes("泣く"));
});

// Colloquial contractions the old flat suffix table could not reach at all.
test("deinflects colloquial contractions", () => {
  assert.ok(forms("食べちゃう").includes("食べる"));
  assert.ok(forms("食べとく").includes("食べる"));
  assert.ok(forms("読んじゃった").includes("読む"));
});

// A rule only fires when the grammatical state allows it: い-adjectives are not
// verbs, which a flat table has no way to know.
test("rules are gated by grammatical condition", () => {
  assert.ok(forms("高くなかった").includes("高い"));
  assert.ok(!forms("高くなかった").includes("高る"), "an i-adjective must never deinflect as a verb");
  const found = deinflect("食べてる").find((candidate) => candidate.term === "食べる");
  assert.ok(found?.dictionaryForm, "食べる is a dictionary form");
});

// The rule gates daidai 0.5.0 added, as Reader's engine must honour them.
const steps = (surface: string, lemma: string) => deinflect(surface).filter((candidate) => candidate.term === lemma)
  .sort((a, b) => a.inflections.length - b.inflections.length)[0]?.inflections;
const reaches = (surface: string, lemma: string, step?: string) =>
  deinflect(surface).some((candidate) => candidate.term === lemma && (!step || candidate.inflections.includes(step)));

test("a circumfix reads whole, its prefix adding no step of its own", () => {
  assert.deepEqual(steps("お読みになる", "読む"), ["お〜になる"]);
  assert.deepEqual(steps("お待ちいたしました", "待つ"), ["-た", "-ます", "お〜する"]);
  assert.ok(deinflect("ご説明します").some((candidate) => candidate.term === "説明" && matchesPos(candidate, ["vs"])));
});

test("neither half of a circumfix reads alone", () => {
  for (const [surface, lemma] of [["おきる", "きる"], ["お茶", "茶"], ["お読む", "読む"], ["頼りになる", "頼る"], ["おかえし", "かえる"]]) {
    assert.ok(!reaches(surface!, lemma!), `${surface} must not read as ${lemma}`);
  }
});

test("a rule with notAfter never follows those transforms", () => {
  assert.ok(!reaches("こうてき", "こう", "-てくる"));
  assert.ok(!reaches("かいてき", "かく", "-てくる"));
  assert.deepEqual(steps("持ってくる", "持つ"), ["-てくる", "-て"]);
});

test("a kanji-stem rule needs a kanji and two characters in what it leaves", () => {
  assert.deepEqual(steps("元気そう", "元気"), ["-そう"]);
  assert.ok(deinflect("元気そう").some((candidate) => candidate.term === "元気" && matchesPos(candidate, ["adj-na"])));
  assert.ok(!reaches("かんそう", "かん", "-そう"));
  assert.deepEqual(steps("食べな", "食べる"), ["-な"]);
  for (const [surface, lemma] of [["よびな", "よぶ"], ["みな", "みる"], ["おかしな", "おかす"]]) {
    assert.ok(!reaches(surface!, lemma!, "-な"), `${surface} must not read as ${lemma}`);
  }
});

test("the negative imperative and the negative te-form are one step each", () => {
  assert.deepEqual(steps("行くな", "行く"), ["imperative negative"]);
  assert.deepEqual(steps("食べないで", "食べる"), ["-ないで"]);
});

test("たって is the concessive, after a past or an adjective's く", () => {
  assert.deepEqual(steps("行ったって", "行く"), ["-たって"]);
  assert.deepEqual(steps("高くたって", "高い"), ["-たって"]);
  assert.deepEqual(steps("行かなくたって", "行く"), ["-たって", "negative"]);
});

// A step reads its transform's name: 持ってった's past comes from the てく twin
// of -た, whose id is "-た (てく)".
test("spoken てく and でく read as ていく, never on てくる's and ている's stems", () => {
  assert.deepEqual(steps("持ってく", "持つ"), ["-ていく", "-て"]);
  assert.deepEqual(steps("持ってった", "持つ"), ["-た", "-ていく", "-て"]);
  assert.deepEqual(steps("飛んでって", "飛ぶ"), ["-て", "-ていく", "-て"]);
  for (const surface of ["行ってきます", "食べていた"]) {
    assert.ok(!deinflect(surface).some((candidate) => candidate.inflections.includes("-ていく")), surface);
  }
});

test("irregular classes follow daidai's paradigm", () => {
  for (const surface of ["屈さない", "屈した", "屈せば"]) {
    assert.ok(deinflect(surface).some((candidate) => candidate.term === "屈す" && matchesPos(candidate, ["vs-c"])), surface);
  }
  assert.ok(deinflect("良くありません").some((candidate) => candidate.term === "良い" && matchesPos(candidate, ["adj-ix"])));
  // Katakana is kana: イい takes いい's よ, so イくない is no form of it.
  assert.ok(!deinflect("イくない").some((candidate) => candidate.term === "イい" && matchesPos(candidate, ["adj-ix"])));
  assert.ok(!deinflect("た").some((candidate) => candidate.term === "る" && matchesPos(candidate, ["v1-s"])));
});

// Daidai's test_irregular_classes_reject_a_regular_stem_under_any_rule: a stem
// only the regular class writes is wrong under any ending, not just a generated one.
test("irregular classes reject a regular stem under any rule", () => {
  const accepted = (surface: string, base: string, pos: string) =>
    deinflect(surface).some((candidate) => candidate.term === base && matchesPos(candidate, [pos]));
  for (const [surface, base, pos] of [
    ["いく", "いい", "adj-ix"], ["いさ", "いい", "adj-ix"], ["いそう", "いい", "adj-ix"], ["かっこいそう", "かっこいい", "adj-ix"],
    ["行いちゃった", "行く", "v5k-s"], ["行いちまう", "行く", "v5k-s"], ["問っちゃう", "問う", "v5u-s"], ["あれる", "ある", "v5r-i"],
  ]) assert.ok(!accepted(surface!, base!, pos!), surface);
  for (const [surface, base, pos] of [
    ["行っちゃう", "行く", "v5k-s"], ["行きそう", "行く", "v5k-s"], ["おっしゃりたい", "おっしゃる", "v5aru"], ["良さ", "良い", "adj-ix"],
    ["あらず", "ある", "v5r-i"], ["いいでしょう", "いい", "adj-ix"], ["方がいいでしょう", "方がいい", "adj-ix"],
  ]) assert.ok(accepted(surface!, base!, pos!), surface);
});

test("short commands, concessions and contracted motion retain their predicate class", () => {
  const cases = [
    ["行きな", "行く", "v5k-s"], ["行くな", "行く", "v5k-s"],
    ["食べな", "食べる", "v1"], ["食べるな", "食べる", "v1"],
    ["行ったって", "行く", "v5k-s"], ["飲んだって", "飲む", "v5m"],
    ["食べてく", "食べる", "v1"], ["走ってった", "走る", "v5r"],
    ["行ってった", "行く", "v5k-s"], ["そうだったり", "そうだ", "cop"],
  ];
  for (const contextual of [false, true]) {
    for (const [surface, base, pos] of cases) {
      const candidates = deinflect(surface!, { contextual }).filter((candidate) => candidate.term === base);
      assert.ok(candidates.some((candidate) => matchesPos(candidate, [pos!])), `${surface} → ${base} (${pos})`);
      assert.ok(!candidates.some((candidate) => matchesPos(candidate, ["n"])), `${surface} must not inflect a noun`);
    }
  }
});
