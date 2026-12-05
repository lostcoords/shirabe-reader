import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import test from "node:test";
import { installTerms, term } from "./support/pack.js";
import { installWindow } from "./support/dom.js";
import { lookupOffline } from "../src/common/offline-dictionary.js";
import type { Request } from "../src/common/messages.js";

// Hover lookup, the Yomitan way: the text from the character under the pointer
// on, looked up as the longest word the installed dictionary holds there. No
// account, no network and no cut of the page: what the pointer is over is all
// it reads.

const HOST = "https://shirabe.test";

const words = [
  term("jmdict:1464530", "日本語", "日本語", "にほんご", "Japanese language"),
  term("jmdict:1582710", "日本", "日本", "にほん", "Japan"),
  term("jmdict:1522150", "本", "本", "ほん", "book"),
  term("jmdict:1358280", "食べる", "食べる", "たべる", "to eat", true, "v1"),
  term("jmdict:1467640", "猫", "猫", "ねこ", "cat"),
];

type Scan = { query: string; definition: { headword: string; entry?: string; sourceForm?: string; inflection?: string[] } | null };

/**
 * Point at `offset` inside the `index`th text node of `html` and run the lookup
 * the extension runs: the card's caret scan reads the text from there on, the
 * extension's card host asks the worker for it, and the worker answers from the
 * installed pack. Returns what was asked and what came back.
 */
async function hoverAt(html: string, index: number, offset: number): Promise<{ scan: Scan | null; asked: Request[] }> {
  const window = installWindow({ html: `<p>${html}</p>` });
  const document = window.document;
  const walker = document.createTreeWalker(document.body, window.NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as unknown as Text);
  const node = nodes[index]!;
  Object.assign(document, { caretPositionFromPoint: () => ({ offsetNode: node, offset }) });
  (window.Range.prototype as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect =
    () => new window.DOMRect(10, 10, 10, 20) as unknown as DOMRect;

  const { ext } = await import("../src/common/browser.js");
  const asked: Request[] = [];
  ext.runtime.sendMessage = (async (message: Request) => {
    asked.push(message);
    if (message.type !== "lookup") return { ok: true };
    return { ok: true, type: "lookup", definition: await lookupOffline(message.query, ["eng"], HOST) };
  }) as typeof ext.runtime.sendMessage;

  const { scanTargetAt } = await import("@shirabe-org/card/word-card/scan");
  const { extensionHost } = await import("../src/content/card-host.js");
  const target = scanTargetAt({ target: node.parentElement, clientX: 15, clientY: 20 } as unknown as MouseEvent);
  if (!target) return { scan: null, asked };
  const result = await extensionHost.lookup(target.query, "text");
  assert.equal(result.status, "found");
  return { scan: { query: target.query, definition: result.status === "found" ? result.definition ?? null : null }, asked };
}

test("hover looks up the longest word starting at the caret", async () => {
  await installTerms(words);

  const { scan, asked } = await hoverAt("日本語を話す", 0, 0);

  assert.equal(scan?.query, "日本語を話す");
  assert.equal(scan?.definition?.headword, "日本語", "日本語 is longer than 日本, which also starts here");
  assert.equal(scan?.definition?.sourceForm, "日本語", "the matched span is what the page highlights");
  assert.deepEqual(asked, [{ type: "lookup", query: "日本語を話す", kind: "word" }],
    "the worker is asked for the text from the caret, with no sentence to cut");
});

test("hover reduces an inflected form to its dictionary word", async () => {
  await installTerms(words);

  const { scan } = await hoverAt("猫が食べた", 0, 2);

  assert.equal(scan?.definition?.headword, "食べる");
  assert.equal(scan?.definition?.sourceForm, "食べた");
  assert.deepEqual(scan?.definition?.inflection, ["past"]);
});

test("a caret inside a word starts the lookup there, and a caret on a word boundary starts the next word", async () => {
  await installTerms(words);

  const inside = await hoverAt("日本語", 0, 1);
  assert.equal(inside.scan?.query, "本語");
  assert.equal(inside.scan?.definition?.headword, "本", "the scan reads from the caret, not from where a word begins");

  const boundary = await hoverAt("日本語猫", 0, 3);
  assert.equal(boundary.scan?.definition?.headword, "猫");
});

test("a word split across inline markup is matched whole", async () => {
  await installTerms(words);

  const { scan } = await hoverAt("<b>日本</b>語を<a>読む</a>", 0, 0);

  assert.equal(scan?.query.startsWith("日本語を"), true, "the scan reads on past the end of the <b>");
  assert.equal(scan?.definition?.headword, "日本語");
  assert.equal(scan?.definition?.sourceForm, "日本語");
});

test("text the dictionary does not hold opens no word, and text that is not Japanese is never looked up", async () => {
  await installTerms(words);

  const missing = await hoverAt("ぬぬぬ", 0, 0);
  assert.equal(missing.scan?.definition, null);

  const latin = await hoverAt("plain English", 0, 2);
  assert.equal(latin.scan, null);
  assert.deepEqual(latin.asked, []);
});
