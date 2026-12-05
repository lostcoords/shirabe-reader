import assert from "node:assert/strict";
import test from "node:test";
import { installWindow, pageChrome } from "./support/dom.js";
import type { Request } from "../src/common/messages.js";

// The content script as a signed-out reader with a dictionary installed meets
// it: hovering raw page text looks up the word at the pointer, and nothing on
// the page is rewritten or sent anywhere.

const chrome = pageChrome({ config: { apiBase: "https://shirabe.test", scanModifier: "none", lookupDelay: 0 } });
const sent: Request[] = [];
chrome.runtime.sendMessage = (async (message: Request) => {
  sent.push(message);
  if (message.type === "dictionaryStatus") return { ok: true, type: "dictionaryStatus", dictionary: { installed: true } };
  if (message.type === "lookup") {
    return { ok: true, type: "lookup", definition: {
      headword: "日本語", reading: "にほんご", sourceForm: "日本語", entry: "jmdict:1464530", url: "https://shirabe.test/word/日本語",
      pitch: [], examples: [], senses: [ { position: 0, partsOfSpeech: [], tags: [], glosses: [ { lang: "eng", tag: "EN", text: "Japanese" } ] } ],
    } };
  }
  return { ok: false, error: "not in this test" };
}) as never;
globalThis.chrome = chrome as never;
const window = installWindow({ frames: true,
  html: '<p>日本語を話す</p><video></video><div class="asbplayer-offscreen"><div id="line">猫を見た</div></div>' });
Object.assign(globalThis, { location: window.location });
const text = window.document.querySelector("p")!.firstChild!;
Object.assign(window.document, { caretPositionFromPoint: () => ({ offsetNode: text, offset: 0 }) });
(window.Range.prototype as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect =
  () => new window.DOMRect(10, 10, 10, 20) as unknown as DOMRect;
const booted = import("../src/content/content.js").then(() => new Promise((resolve) => setTimeout(resolve, 20)));

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("hovering raw text looks up the text from the pointer on, and leaves the page as it was", async () => {
  await booted;
  const event = new window.MouseEvent("mousemove", { bubbles: true, clientX: 15, clientY: 20 });
  Object.defineProperty(event, "isTrusted", { value: true });
  window.document.querySelector("p")!.dispatchEvent(event as never);
  await wait(120);

  assert.deepEqual(sent.filter((message) => message.type.startsWith("lookup")),
    [ { type: "lookup", query: "日本語を話す", kind: "word" } ],
    "one lookup of the text at the caret, with no sentence for a tokenizer to cut");
  assert.equal(window.document.querySelector("p")!.innerHTML, "日本語を話す", "the page text is untouched");
  assert.equal(sent.some((message) => message.type === "parseBatchOnline"), false, "a signed-out reader sends no page text");
});

test("a signed-out reader's subtitles are left as the page drew them", async () => {
  await booted;
  window.document.getElementById("line")!.textContent = "犬を見た";
  await wait(200);

  assert.equal(window.document.querySelector(".sb-word"), null, "no word is wrapped anywhere on the page");
  assert.equal(window.document.getElementById("line")!.innerHTML, "犬を見た");
  assert.deepEqual(sent.filter((message) => /parse/i.test(message.type)), [],
    "no subtitle text went anywhere to be cut, on this device or off it");
});

test.after(() => window.happyDOM.close());
