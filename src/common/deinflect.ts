// Rule-based Japanese deinflection: an inflected surface form back to the
// dictionary form(s) it could come from, naming each step along the way.
//
// The rule set (resources/japanese-transforms.json) and this algorithm are
// ported from Yomitan's Japanese language transforms and LanguageTransformer,
// by way of daidai's Ruby port: the same gem the website already uses to name
// inflections (see tokens_helper.rb), so a chain reads identically in the
// extension and on the page. Both upstreams are GPL-3.0; see ../../LICENSE and
// ../../NOTICE.
//
// Why rules rather than a suffix table: every rule declares the grammatical
// state it consumes and produces (`conditionsIn`/`conditionsOut`: Ichidan,
// Godan, Kuru, Suru, i-adjective…), so a rule only fires when the form actually
// permits it. A flat table happily "deinflects" 高くなかった as if 高い were a verb.
//
// The three tables below and test/fixtures/irregular-parity.json are written by
// Shirabe from the daidai it runs: after a daidai release, run
// `bin/reader export-resources <this checkout>` in Shirabe and commit the result here.
import transformData from "./resources/japanese-transforms.json" with { type: "json" };
import irregularData from "./resources/irregular-forms.json" with { type: "json" };
import labelData from "./resources/inflection-labels.json" with { type: "json" };

export type Deinflection = {
  term: string;
  inflections: string[]; // surface → dictionary order, e.g. ["-た", "-ます"]
  dictionaryForm: boolean; // grammatical class only; dictionary existence is checked by the caller
  conditions: number; // grammatical class the dictionary form must satisfy (bitflags)
  baseSurface: string;
};

const LABELS: Record<string, string> = labelData.labels;

export const inflectionLabel = (name: string): string => LABELS[name] ?? name;

export function displayInflections(labels: readonly string[]): string[] {
  const compound = labels.find((label) => labelData.subsuming.includes(label));
  const display: Record<string, string> = labelData.display;
  return (compound ? [compound] : labels).map((label) => display[label] ?? label);
}

type RawRule = {
  type: string; inflected: string; deinflected: string; conditionsIn: string[]; conditionsOut: string[];
  stem?: string; notAfter?: string[];
};
type RawTransform = { name: string; rules: RawRule[] };
type RawCondition = { name: string; isDictionaryForm: boolean; subConditions?: string[] | null };

type Rule = {
  prefix: boolean;
  isInflected: RegExp;
  deinflect: (text: string) => string;
  conditionsIn: number;
  conditionsOut: number;
  kanjiStem: boolean; // "stem": "kanji": what the rule leaves needs a kanji and two characters
  notAfter: ReadonlySet<string> | null; // never fires right after a rule of these transforms
};
type Transform = { id: string; name: string; named: boolean; rules: Rule[]; heuristic: RegExp };
type TransformedText = { text: string; conditions: number; trace: Array<{ transform: string; ruleIndex: number; text: string }> };

const conditions = transformData.conditions as unknown as Record<string, RawCondition>;
const rawTransforms = transformData.transforms as unknown as Record<string, RawTransform>;

// Each leaf condition gets its own bit; a parent is the OR of its children.
// Resolved iteratively because a parent can be listed before its children.
function computeConditionFlags(): Record<string, number> {
  const flags: Record<string, number> = {};
  let nextIndex = 0;
  let targets = Object.keys(conditions);
  while (targets.length) {
    const remaining: string[] = [];
    for (const type of targets) {
      const sub = conditions[type]?.subConditions;
      if (!sub) {
        if (nextIndex >= 32) throw new Error("Too many deinflection conditions (max 32).");
        flags[type] = 1 << nextIndex;
        nextIndex += 1;
      } else {
        const resolved = strictFlags(flags, sub);
        if (resolved == null) remaining.push(type);
        else flags[type] = resolved;
      }
    }
    if (remaining.length === targets.length) throw new Error("Cycle in deinflection sub-conditions.");
    targets = remaining;
  }
  return flags;
}

// OR the named conditions' flags; null when one isn't assigned yet, so
// resolution can defer it to a later pass.
function strictFlags(flags: Record<string, number>, types: readonly string[]): number | null {
  let result = 0;
  for (const type of types) {
    const flag = flags[type];
    if (flag == null) return null;
    result |= flag;
  }
  return result;
}

const CONDITION_FLAGS = computeConditionFlags();

const DICTIONARY_MASK = Object.entries(conditions)
  .reduce((mask, [type, condition]) => (condition.isDictionaryForm ? mask | (CONDITION_FLAGS[type] ?? 0) : mask), 0);

// The conditions a prefix rule waits for (o-v1, o-v5, o-vs).
const AWAITING_MASK = Object.values(rawTransforms).flatMap((transform) => transform.rules)
  .filter((rule) => rule.type === "prefix")
  .reduce((mask, rule) => mask | (strictFlags(CONDITION_FLAGS, rule.conditionsIn) ?? 0), 0);
const NOT_AWAITING = Object.values(CONDITION_FLAGS).reduce((mask, flag) => mask | flag, 0) & ~AWAITING_MASK;

const KANJI_STEM = /^(?=.*\p{Script=Han}).{2,}$/u;

// Inflected/deinflected fragments are literal kana/kanji: no regex
// metacharacters: so they are matched verbatim, as Yomitan's helpers do.
function buildRule(rule: RawRule): Rule {
  const { inflected, deinflected } = rule;
  let isInflected: RegExp;
  let deinflect: (text: string) => string;
  switch (rule.type) {
    case "suffix":
      isInflected = new RegExp(`${inflected}$`);
      deinflect = (text) => text.slice(0, text.length - inflected.length) + deinflected;
      break;
    case "wholeWord":
      isInflected = new RegExp(`^${inflected}$`);
      deinflect = () => deinflected;
      break;
    case "prefix":
      isInflected = new RegExp(`^${inflected}.`, "u");
      deinflect = (text) => deinflected + text.slice(inflected.length);
      break;
    default:
      throw new Error(`Unknown deinflection rule type: ${rule.type}`);
  }
  if (rule.stem !== undefined && rule.stem !== "kanji") throw new Error(`Unknown deinflection stem requirement: ${rule.stem}`);
  for (const id of rule.notAfter ?? []) {
    if (!(id in rawTransforms)) throw new Error(`Unknown transform in notAfter: ${id}`);
  }
  return {
    prefix: rule.type === "prefix",
    isInflected,
    deinflect,
    conditionsIn: strictFlags(CONDITION_FLAGS, rule.conditionsIn) ?? 0,
    conditionsOut: strictFlags(CONDITION_FLAGS, rule.conditionsOut) ?? 0,
    kanjiStem: rule.stem === "kanji",
    notAfter: rule.notAfter ? new Set(rule.notAfter) : null,
  };
}

const TRANSFORMS: Transform[] = Object.entries(rawTransforms).map(([id, transform]) => {
  const rules = transform.rules.map(buildRule);
  return {
    id, name: transform.name, rules,
    // A prefix step completes its suffix's name (お〜になる), so it adds none.
    named: !rules.every((rule) => rule.prefix),
    heuristic: new RegExp(rules.map((rule) => rule.isInflected.source).join("|"), "u"),
  };
});
const TRANSFORMS_BY_ID = new Map(TRANSFORMS.map((transform) => [transform.id, transform]));

const conditionsMatch = (current: number, following: number): boolean => current === 0 || (current & following) !== 0;

// Breadth-first over every rule that can apply, exactly as Yomitan's
// LanguageTransformer#transform: `results` grows while it is walked, so a form
// reached by one rule is itself re-examined by all of them.
function transform(source: string): TransformedText[] {
  const results: TransformedText[] = [{ text: source, conditions: 0, trace: [] }];
  for (let index = 0; index < results.length; index += 1) {
    const current = results[index];
    for (const item of TRANSFORMS) {
      if (!item.heuristic.test(current.text)) continue;
      item.rules.forEach((rule, ruleIndex) => {
        // A prefix rule waits for the condition its suffix left (お〜になる),
        // so it never fires on the surface.
        if (rule.prefix ? (current.conditions & rule.conditionsIn) === 0 : !conditionsMatch(current.conditions, rule.conditionsIn)) return;
        if (!rule.isInflected.test(current.text)) return;
        if (rule.notAfter?.has(current.trace[0]?.transform ?? "")) return;
        // Cycle guard: the same rule already fired on this exact text.
        if (current.trace.some((frame) => frame.transform === item.id && frame.ruleIndex === ruleIndex && frame.text === current.text)) return;
        const text = rule.deinflect(current.text);
        if (rule.kanjiStem && !KANJI_STEM.test(text)) return;
        results.push({
          text,
          conditions: rule.conditionsOut,
          trace: [{ transform: item.id, ruleIndex, text: current.text }, ...current.trace],
        });
      });
    }
  }
  return results;
}

// The dictionary-form classes a candidate's conditions name (v1, adj-na, …),
// as daidai's Deinflection#word_classes lists them.
export const wordClasses = (mask: number): string[] => Object.entries(conditions)
  .filter(([type, condition]) => condition.isDictionaryForm && (mask & (CONDITION_FLAGS[type] ?? 0)) !== 0)
  .map(([type]) => type);

// Every candidate base form for `text`, each with its named inflection chain.
// Drops the zero-transform identity: callers probe the exact form separately.
export function deinflect(text: string, { contextual = false }: { contextual?: boolean } = {}): Deinflection[] {
  const byKey = new Map<string, Deinflection>();
  for (const result of transform(text)) {
    if (!result.trace.length || !result.text.length) continue;
    // A stem still waiting for its prefix (待つ left by お〜する from 待ちいたします) is half a form.
    if (result.conditions !== 0 && (result.conditions & NOT_AWAITING) === 0) continue;
    // trace is innermost-first; reverse so names read surface → dictionary form.
    const inflections = result.trace.slice().reverse().flatMap((frame) => {
      const step = TRANSFORMS_BY_ID.get(frame.transform)!;
      return step.named ? [step.name] : [];
    });
    const baseSurface = result.trace[0]!.text;
    const key = `${result.text}\0${inflections.join(",")}\0${baseSurface}`;
    // Two rules can reach the same form by the same-named path but declare
    // different classes: 来た → 来る fires both the generic ichidan た→る (v1) and
    // the kuru 来た→来る (vk). OR their conditions so the candidate advertises every
    // class it could be; otherwise the first-seen (v1) shadows the real vk and a
    // part-of-speech-gated lookup rejects 来る against its vk entry.
    const existing = byKey.get(key);
    if (existing) {
      existing.conditions |= result.conditions;
      existing.dictionaryForm ||= (result.conditions & DICTIONARY_MASK) !== 0;
    } else {
      byKey.set(key, { term: result.text, inflections, dictionaryForm: (result.conditions & DICTIONARY_MASK) !== 0, conditions: result.conditions, baseSurface });
    }
  }
  const candidates = [...byKey.values()];
  const expanded = text.replace(/([てで])く$/u, "$1いく").replace(/([てで])った$/u, "$1いった");
  if (expanded !== text) candidates.push(...deinflect(expanded));
  if (/[ただ]って$/u.test(text)) {
    candidates.push(...deinflect(text.slice(0, -2)).filter((form) => form.inflections.includes("-た"))
      .map((form) => ({ ...form, inflections: ["concessive_tatte", ...form.inflections.filter((step) => step !== "-た")] })));
  }
  if (!contextual) return candidates;
  const nominalClasses = (CONDITION_FLAGS["vs-noun"] ?? 0) | (CONDITION_FLAGS["adj-na"] ?? 0) | (CONDITION_FLAGS.n ?? 0);
  return candidates.flatMap((candidate) => {
    const predicatePhrase = candidate.inflections.includes("permission") || candidate.inflections.includes("exemption");
    const adjectiveAdverb = candidate.inflections.includes("adverbial") ? CONDITION_FLAGS["adj-na"] ?? 0 : 0;
    const excluded = (nominalClasses & ~adjectiveAdverb) | (predicatePhrase ? CONDITION_FLAGS.copula ?? 0 : 0);
    const conditions = candidate.conditions & ~excluded;
    return conditions ? [{ ...candidate, conditions, dictionaryForm: (conditions & DICTIONARY_MASK) !== 0 }] : [];
  });
}

// Which grammatical class(es) a set of JMdict part-of-speech codes satisfies, as
// deinflection condition bitflags. Lets a caller reject a deinflection whose
// dictionary form can't be that class: e.g. いつだった "deinflects" to いつだつ by
// the godan った→つ rule (conditionsOut v5), but 逸脱 is a noun/suru-verb, never a
// godan verb, so the match is spurious and must be dropped. Codes that aren't a
// conjugating class (nouns, particles, vt/vi, expressions) contribute nothing.
export function posConditionFlags(pos: readonly string[]): number {
  let flags = 0;
  for (const code of pos) {
    if (code === "vs") flags |= CONDITION_FLAGS["vs-noun"] ?? 0;
    const condition = conditionForPos(code);
    if (condition) flags |= CONDITION_FLAGS[condition] ?? 0;
  }
  return flags;
}

type ConjugationRow = { form: string; negative: boolean; polite: boolean; stem: number; okuri: string; euphr: string | null; euphk: string | null };
type ConjugatedForm = { cell: string; text: string };
const PARADIGMS = irregularData.rows as Record<string, ConjugationRow[]>;
// Each irregular class, mapped to the regular class it departs from in a few cells (行った, not 行いた).
const REGULAR_CLASS: Record<string, string> = irregularData.regular;

export function matchesPos(candidate: Deinflection, codes: readonly string[]): boolean {
  return codes.some((code) => {
    // Daidai reads the godan negative (愛さない) only after a kanji: in kana, ださない is 出す.
    const godanSuru = code === "vs-s" && /\p{Script=Han}する$/u.test(candidate.term) ? CONDITION_FLAGS["vs-s"] ?? 0 : 0;
    if (!(candidate.conditions & (posConditionFlags([code]) | godanSuru))) return false;
    return compatibleIrregularForm(candidate, code);
  });
}

// Daidai's Deinflection#compatible_irregular_form?: the paradigm decides an
// irregular word's base. A form it generates must be one of its forms, and the
// base of any other ending must not start with a stem only the regular class
// writes (行い, 問っ, いい's い).
function compatibleIrregularForm({ term, inflections, baseSurface }: Deinflection, code: string): boolean {
  const regular = REGULAR_CLASS[code];
  if (!regular) return true;
  const word = conjugate(term, code);
  if (!word.length) return false;
  if (irregularData.rules.includes(inflections[inflections.length - 1]!)) {
    // The paradigm lists 良くありません, not the 良くあります the rules reach it through.
    const bases = [baseSurface, baseSurface.replace(/ます$/u, "ません")];
    return word.some((form) => bases.includes(form.text));
  }
  // A base that starts with the whole word (いいだろう) uses no stem of the
  // regular class's, though it starts with one (い, from いかった).
  if (baseSurface.startsWith(term)) return true;
  return !regularStems(term, word, conjugate(term, regular)).some((stem) => baseSurface.startsWith(stem));
}

// What the regular class writes where the irregular one differs, cut back to
// where the two part (行いた against 行った leaves 行い). A stem the irregular
// class also writes outside its dictionary form is no evidence: ある's passive
// あられる keeps あら, though あらない is wrong.
function regularStems(term: string, word: ConjugatedForm[], regular: ConjugatedForm[]): string[] {
  const stems = new Set<string>();
  for (const form of regular) {
    const cell = word.filter((irregular) => irregular.cell === form.cell).map((irregular) => irregular.text);
    const text = [...form.text];
    if (!cell.length) {
      // A cell the irregular class leaves empty (ゆく has no ゆった or ゆいた)
      // rules out the regular form's stem, cut where it leaves the word (ゆい),
      // and the 促音便 its class writes elsewhere (ゆっ).
      const dictionary = [...term];
      stems.add(text.slice(0, sharedStart(text, dictionary) + 1).join("")).add(`${dictionary.slice(0, -1).join("")}っ`);
      continue;
    }
    const shared = Math.max(...cell.map((other) => sharedEnding(text, [...other])));
    stems.add(text.slice(0, text.length - shared).join(""));
  }
  return [...stems].filter((stem) => stem && !word.some(({ text }) => !text.startsWith(term) && text.startsWith(stem)));
}

function sharedStart(one: string[], other: string[]): number {
  let length = 0;
  while (length < Math.min(one.length, other.length) && one[length] === other[length]) length += 1;
  return length;
}

function sharedEnding(one: string[], other: string[]): number {
  let length = 0;
  while (length < Math.min(one.length, other.length) && one[one.length - 1 - length] === other[other.length - 1 - length]) length += 1;
  return length;
}

// Daidai.conjugate for a class whose paradigm Reader carries: every row's form
// of `term`, by the cell it fills.
const conjugate = (term: string, code: string): ConjugatedForm[] => (PARADIGMS[code] ?? []).flatMap((row) => {
  const text = construct(term, row);
  return text === null ? [] : [{ cell: `${row.form} ${row.negative} ${row.polite}`, text }];
});

// Daidai's Conjugator#construct (from jconj): drop `stem` characters, one more
// where a euphonic change applies, then add the euphonic character and the
// ending. The next-to-last character decides kana (euphr) or kanji (euphk),
// katakana counting as kana. Daidai's katakana-ending case is left out: no
// rule reaches a word it would change.
function construct(term: string, row: ConjugationRow): string | null {
  const text = [...term];
  if (text.length < 2) return null;
  // Read ゆく, 行く has no 促音便: its past is いった.
  if (term.endsWith("ゆく") && row.okuri.startsWith("っ")) return null;
  const inflecting = text[text.length - 2]!;
  const kana = (inflecting > "あ" && inflecting <= "ん") || (inflecting > "ア" && inflecting <= "ン");
  const euphony = kana ? row.euphr : row.euphk;
  const cut = text.length - row.stem - (euphony === null ? 0 : 1);
  return cut < 0 ? null : text.slice(0, cut).join("") + (euphony ?? "") + row.okuri;
}

function conditionForPos(code: string): string | null {
  if (code === "cop") return "copula";
  if (code === "n" || code === "adj-na") return code;
  if (code === "adj-i" || code === "adj-ix") return "adj-i";
  if (code === "vk") return "vk"; // 来る
  if (code === "vz") return "vz"; // ずる
  if (code === "vs-c") return "v5"; // 屈す, the classical する, conjugates as godan
  if (code.startsWith("vs")) return "vs"; // する: vs, vs-s, vs-i
  if (code.startsWith("v1")) return "v1"; // 一段: v1, v1-s
  if (code.startsWith("v5")) return "v5"; // 五段: every class
  return null;
}
