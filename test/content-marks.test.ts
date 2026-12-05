import assert from "node:assert/strict";
import test from "node:test";
import { installWindow, pageChrome } from "./support/dom.js";
import type { Request } from "../src/common/messages.js";

// The content script as a signed-in reader meets it: subtitles are marked from
// Shirabe's cut of each line, furigana included, and a line Shirabe cannot
// answer for stays as the page drew it.

const chrome = pageChrome({ config: {
  apiBase: "https://shirabe.test", accessToken: "access-token", accessTokenExpiresAt: "2999-01-01T00:00:00Z", refreshToken: "refresh-token",
  scopes: ["user:profile:read", "user:dictionary:read"], account: "Reader", furiganaMode: "all",
} });
const sent: Request[] = [];
let online = true;
chrome.runtime.sendMessage = (async (message: Request) => {
  sent.push(message);
  if (message.type === "dictionaryStatus") return { ok: true, type: "dictionaryStatus", dictionary: { installed: true } };
  if (message.type === "states") return { ok: true, type: "states", states: {}, details: {} };
  if (message.type !== "parseBatchOnline") return { ok: false, error: "not in this test" };
  if (!online) return { ok: true, type: "parseBatchOnline", accepted: false, studied: false, tokens: [] };
  return { ok: true, type: "parseBatchOnline", accepted: true, studied: true, tokens: message.texts.map((text) => [
    { start: 0, length: 1, surface: text[0], reading: "ネコ", lemma: text[0], pos: "noun", kind: "word", content: true, state: "none" },
    { start: 1, length: text.length - 1, surface: text.slice(1), reading: null, lemma: text.slice(1), pos: "", content: false, state: "none" },
  ]) };
}) as never;
globalThis.chrome = chrome as never;
const window = installWindow({ frames: true, html: '<video></video><div class="asbplayer-offscreen"><div id="line">猫を見た</div></div>' });
Object.assign(globalThis, { location: window.location });
const booted = import("../src/content/content.js").then(() => new Promise((resolve) => setTimeout(resolve, 20)));

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const line = () => window.document.getElementById("line")!;

test("a subtitle line is marked from Shirabe's cut, with its furigana", async () => {
  await booted;
  await wait(200);

  assert.deepEqual(sent.filter((message) => message.type === "parseBatchOnline").map((message) => message.type === "parseBatchOnline" && message.texts),
    [ [ "猫を見た" ] ], "the line went to Shirabe once");
  const word = line().querySelector(".sb-word[data-lemma='猫']");
  assert.ok(word, "the word Shirabe cut is a word on the page");
  assert.equal(word.querySelector("rt")?.textContent, "ネコ", "its reading is Shirabe's reading");
  assert.equal(line().querySelectorAll(".sb-word").length, 1, "the rest of the line is not a word");
});

test("a line Shirabe cannot answer for stays plain text", async () => {
  online = false;
  line().textContent = "犬を見た";
  await wait(200);

  assert.equal(line().innerHTML, "犬を見た", "nothing on the line was rewritten");
  assert.equal(line().querySelector(".sb-word"), null);
});

test.after(() => window.happyDOM.close());
