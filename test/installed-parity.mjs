import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import { createRequire } from "node:module";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { verifyPopupLayout } from "./support/popup-layout.mjs";
import { verifyCardTheme } from "./support/card-theme.mjs";
import { verifyPageControls } from "./support/page-controls.mjs";

const { chromium } = createRequire(resolve("package.json"))("playwright");
const extension = resolve("dist/verify/chrome");
execFileSync(process.execPath, ["build.mjs", "chrome", "--outdir=dist/verify/chrome"], { stdio: "inherit" });
const profile = mkdtempSync(join(tmpdir(), "shirabe-installed-parity-"));
const term = {
  type: "term", id: "jmdict:banana", dictionary: "jmdict", headword: "バナナ",
  expressions: [{ text: "バナナ", script: "kana", common: true, tags: [] }],
  readings: [{ text: "バナナ", kind: "kana" }],
  senses: [{ glosses: { eng: ["banana"] }, partsOfSpeech: ["n"], fields: [], misc: [], dialects: [], restrictions: [] }],
};
const alternative = {
  ...term, id: "jmnedict:name", dictionary: "jmnedict", headword: "花捺",
  expressions: [{ text: "花捺", script: "kanji", common: false, tags: [] }],
  readings: [{ text: "ばなな", kind: "kana" }],
  senses: [{ glosses: { eng: ["Banana (name)"] }, partsOfSpeech: [], fields: [], misc: [], dialects: [], restrictions: [] }],
};
const skilled = {
  ...term, id: "jmdict:skilled", headword: "上手い",
  expressions: [{ text: "上手い", script: "kanji", common: true, tags: [] }, { text: "うまい", script: "kana", common: true, tags: [] }],
  readings: [{ text: "うまい", kind: "kana" }],
  senses: [{ ...term.senses[0], glosses: { eng: ["skilful"] }, partsOfSpeech: ["adj-i"] }],
  frequencies: [{ source: "jiten-global", text: "うまい", reading: "うまい", rank: 3224 }],
};
const adverb = {
  ...term, id: "jmdict:well", headword: "上手く",
  expressions: [{ text: "上手く", script: "kanji", common: false, tags: [] }],
  readings: [{ text: "うまく", kind: "kana" }],
  senses: [{ ...term.senses[0], glosses: { eng: ["well"] }, partsOfSpeech: ["adv"], misc: ["uk"] }],
  frequencies: [{ source: "jiten-global", text: "上手く", reading: "うまく", rank: 285081 }],
};
const payload = gzipSync([
  { type: "header", schemaVersion: 7, languages: ["eng", "spa"], source: "Installed parity" }, term, alternative, adverb, skilled,
].map((row) => JSON.stringify(row)).join("\n") + "\n");
let origin;
const manifest = {
  schemaVersion: 7, buildRecipeVersion: 15, minimumExtensionVersion: "0.2.6", contentRevision: "installed-parity",
  builtAt: new Date().toISOString(), artifact: "dictionary.ndjson.gz", compression: "gzip", mediaType: "application/x-ndjson",
  bytes: payload.byteLength, sha256: createHash("sha256").update(payload).digest("hex"),
  counts: { terms: 4, kanji: 0, sentences: 0 }, languages: ["eng", "spa"],
  dictionaries: [
    { slug: "jmdict", version: "installed-parity", languages: ["eng", "spa"] },
    { slug: "jmnedict", version: "installed-parity", languages: ["eng"] },
  ], modifications: [], sources: [],
  audio: { baseUrl: "https://cdn.shirabe.org/audio", path: "words", extension: "m4a", separator: "\x1f",
    engineVersion: 1, salt: "test-salt", defaultVoice: "male", voices: { male: 1628969216, female: 345585728 } },
};
const personalTerm = {
  ...term, id: "my-kokugo:banana", dictionary: "my-kokugo",
  senses: [{ ...term.senses[0], glosses: { jpn: ["バショウ科の果物"] } }],
};
const personalPayload = gzipSync([
  { type: "header", schemaVersion: 7, languages: ["jpn"], source: "Shirabe private dictionary" }, personalTerm,
].map((row) => JSON.stringify(row)).join("\n") + "\n");
const stackFingerprint = "a".repeat(16);
let privateDownloadAuthorized = false;
let onlineParseRequests = 0;
const onlineParseTexts = [];
let parsePackRevision = manifest.contentRevision;
const parsedWord = (surface, lemma, position = 0, reading = lemma) => ({
  startOffset: position, endOffset: position + surface.length, surface, lemma, reading, partOfSpeech: "noun", kind: "word",
});
const parseFixture = (text) => {
  if (text === "上手く。") return [parsedWord("上手く", "上手い", 0, "ウマク"),
    { startOffset: 3, endOffset: 4, surface: "。", lemma: "。", kind: "symbol" }];
  const surface = text.slice(0, -1);
  return [parsedWord(surface, "バナナ"), { startOffset: surface.length, endOffset: text.length, surface: "。", lemma: "。", kind: "symbol" }];
};
const server = createServer(async (request, response) => {
  response.setHeader("Access-Control-Allow-Origin", "*");
  if (request.url.endsWith("/current")) {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ ...manifest, downloadUrl: `${origin}/dictionary.gz` }));
  } else if (request.url === "/dictionary.gz") {
    response.setHeader("Content-Type", "application/gzip");
    response.end(payload);
  } else if (request.url === "/api/v1/me") {
    assert.equal(request.headers.authorization, "Bearer installed-token");
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ user: { displayName: "Reader" }, entitlement: { srs: true } }));
  } else if (request.url === "/api/v1/dictionary-stack") {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ dictionaryStack: { fingerprint: stackFingerprint, sources: [
      { dictionary: "my-kokugo", languages: ["ja"], reveal: "hover" },
      { dictionary: "jmdict", languages: ["en"], reveal: "show" },
    ] } }));
  } else if (request.url === "/api/v1/dictionaries") {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ dictionaries: [
      { slug: "my-kokugo", name: "私の国語辞典", kind: "definition", languages: ["ja"] },
      { slug: "jmdict", name: "Shirabe", kind: "definition", languages: ["en", "es"] },
    ] }));
  } else if (request.url === "/api/v1/dictionary-packs") {
    assert.equal(request.headers.authorization, "Bearer installed-token");
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({
      dictionaryStack: { fingerprint: stackFingerprint, sources: [
        { dictionary: "my-kokugo", languages: ["ja"], reveal: "hover" },
        { dictionary: "jmdict", languages: ["en"], reveal: "show" },
      ] },
      packs: [{ ...manifest, kind: "base", downloadUrl: `${origin}/dictionary.gz` },
        { ...manifest, kind: "overlay", contentRevision: "private-installed", artifact: "personal.ndjson.gz",
        bytes: personalPayload.byteLength, sha256: createHash("sha256").update(personalPayload).digest("hex"),
        counts: { terms: 1, kanji: 0, sentences: 0 }, languages: ["jpn"],
        dictionaries: [{ slug: "my-kokugo", version: "1" }], sources: [],
        downloadUrl: `${origin}/private.gz` }], pendingPacks: [],
    }));
  } else if (request.url === "/private.gz") {
    assert.equal(request.headers.authorization, "Bearer installed-token");
    privateDownloadAuthorized = true;
    response.setHeader("Content-Type", "application/gzip");
    response.end(personalPayload);
  } else if (request.url === "/api/v1/parse") {
    onlineParseRequests += 1;
    if (request.headers.authorization) assert.equal(request.headers.authorization, "Bearer installed-token");
    let body = "";
    for await (const chunk of request) body += chunk;
    const { texts, sources: requestedSources } = JSON.parse(body);
    onlineParseTexts.push(texts);
    response.setHeader("Content-Type", "application/json");
    const sources = request.headers.authorization
      ? ["my-kokugo:ja", "jmdict:en"]
      : requestedSources;
    if (!request.headers.authorization) assert.deepEqual(sources, ["jmdict:en", "jmdict:es", "jmnedict:en"]);
    response.end(JSON.stringify({ stackFingerprint: request.headers.authorization ? stackFingerprint : manifest.contentRevision,
      packRevision: parsePackRevision, sources, results: texts.map((text) => ({ text, tokens: parseFixture(text) })) }));
  } else {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(request.url === "/subtitle"
      ? '<!doctype html><title>Installed parity</title><div class="asbplayer-offscreen"><div>バナナ。</div></div>'
      : `<!doctype html><title>Installed parity</title><p>${request.url === "/adverb" ? "上手く。" : "ﾊﾞﾅﾅ。"}</p>`);
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
origin = `http://127.0.0.1:${server.address().port}`;
let context;
try {
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium", headless: true,
    args: [
      `--disable-extensions-except=${extension}`, `--load-extension=${extension}`,
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
    ],
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker", { timeout: 15000 });
  const id = new URL(worker.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${id}/options/options.html`);
  const response = await page.evaluate(() => chrome.runtime.sendMessage({ type: "dictionaryStatus" }));
  assert.equal(response.ok, true);
  assert.equal(response.type, "dictionaryStatus");
  await page.evaluate(async (apiBase) => {
    const { config = {} } = await chrome.storage.local.get("config");
    await chrome.storage.local.set({ config: { ...config, apiBase, errorReports: false, scanModifier: "none",
    } });
  }, origin);
  const installed = await page.evaluate(() => chrome.runtime.sendMessage({ type: "installDictionary" }));
  assert.equal(installed.ok, true, JSON.stringify(installed));
  await page.waitForFunction(async () => {
    const result = await chrome.runtime.sendMessage({ type: "dictionaryStatus" });
    return result.ok && result.dictionary.installed;
  }, undefined, { timeout: 15000 });
  await verifyPopupLayout(context, id);
  const marked = await page.evaluate(() => chrome.runtime.sendMessage({ type: "lookupWord", surface: "ﾊﾞﾅﾅ", lemma: "バナナ" }));
  assert.equal(marked.ok, true, JSON.stringify(marked));
  assert.equal(marked.definition.entry, "jmdict:banana");
  const signedOut = await page.evaluate(() => chrome.runtime.sendMessage({ type: "parseBatchOnline", texts: ["バナナ。"] }));
  assert.equal(signedOut.accepted, false, JSON.stringify(signedOut));
  const lookup = await page.evaluate(() => chrome.runtime.sendMessage({ type: "lookup", query: "banana" }));
  assert.equal(lookup.definition.entry, "jmdict:banana");
  const [article, tab] = await Promise.all([
    context.waitForEvent("page"),
    page.evaluate((url) => chrome.tabs.create({ url }), `${origin.replace("127.0.0.1", "localhost")}/article`),
  ]);
  await article.waitForLoadState();
  article.on("console", (message) => console.log(`Content: ${message.text()}`));
  await article.waitForFunction(() => document.documentElement.hasAttribute("data-sb-marked"));
  await article.waitForTimeout(750);
  assert.equal(await article.locator("p .sb-word").count(), 0, "opening a page leaves its text untouched until explicitly parsed");
  // Signed out: asking to mark a page offers an account, sends no page text, and
  // leaves the text alone. Lookup is unaffected.
  const beforeSignedOut = onlineParseRequests;
  await page.evaluate((tabId) => chrome.tabs.sendMessage(tabId, { command: "parsePage" }), tab.id);
  await article.waitForTimeout(500);
  assert.equal(await article.locator(".sb-word").count(), 0, "a signed-out page parse marks nothing");
  assert.equal(onlineParseRequests, beforeSignedOut, `a signed-out reader sends no page text: ${JSON.stringify(onlineParseTexts)}`);
  await article.goto(`${origin.replace("127.0.0.1", "localhost")}/adverb`);
  await article.waitForFunction(() => document.documentElement.hasAttribute("data-sb-marked"));
  const rawWord = await article.locator("p").boundingBox();
  assert.ok(rawWord);
  await article.mouse.move(rawWord.x + 2, rawWord.y + rawWord.height / 2);
  await article.locator(".sb-host .sb-visible").waitFor({ timeout: 15000 });
  assert.equal(await article.locator(".sb-word").count(), 0, "hover lookup leaves the rest of the page untouched");
  await article.keyboard.press("Escape");

  // Signed out, subtitles are left as the page drew them: no word is cut on this
  // device, and no cue leaves it.
  const beforeSubtitle = onlineParseRequests;
  const [subtitlePage] = await Promise.all([
    context.waitForEvent("page"),
    page.evaluate((url) => chrome.tabs.create({ url }), `${origin.replace("127.0.0.1", "localhost")}/subtitle`),
  ]);
  await subtitlePage.waitForFunction(() => document.documentElement.hasAttribute("data-sb-marked"));
  await subtitlePage.locator(".asbplayer-offscreen > div").evaluate((element) => { element.textContent = "上手く。"; });
  await subtitlePage.waitForTimeout(750);
  assert.equal(await subtitlePage.locator(".sb-word").count(), 0, "signed-out subtitles stay plain");
  assert.equal(onlineParseRequests, beforeSubtitle, `signed-out subtitle cues stay on the page: ${JSON.stringify(onlineParseTexts)}`);

  await page.evaluate(async ({ accessToken, stackFingerprint }) => {
    const { config = {} } = await chrome.storage.local.get("config");
    await chrome.storage.local.set({ config: { ...config, accessToken, refreshToken: "installed-refresh",
      accessTokenExpiresAt: new Date(Date.now() + 3600000).toISOString(), accountCheckedAt: "",
      scopes: ["user:profile:read", "user:dictionary:read", "user:preferences:read"], dictionaryStackFingerprint: stackFingerprint } });
  }, { accessToken: "installed-token", stackFingerprint });
  assert.equal((await page.evaluate(() => chrome.runtime.sendMessage({ type: "status" }))).status.connected, true);
  const personalInstall = await page.evaluate(() => chrome.runtime.sendMessage({ type: "installDictionary" }));
  assert.equal(personalInstall.ok, true, JSON.stringify(personalInstall));
  const personalLookup = await page.evaluate(() => chrome.runtime.sendMessage({ type: "lookup", query: "バナナ" }));
  assert.equal(personalLookup.definition.entry, "my-kokugo:banana");
  assert.deepEqual(personalLookup.definition.senses.flatMap((sense) => sense.glosses.map((gloss) => gloss.text)),
    ["バショウ科の果物", "banana"]);
  assert.equal(personalLookup.definition.senses[0].dictionary, "私の国語辞典");
  assert.equal(personalLookup.definition.senses[0].covered, true);
  assert.equal(privateDownloadAuthorized, true);
  const personalWord = await page.evaluate(() => chrome.runtime.sendMessage({ type: "lookupWord", surface: "ﾊﾞﾅﾅ", lemma: "バナナ" }));
  assert.equal(personalWord.definition.entry, "my-kokugo:banana", "a marked word opens the reader's own dictionary first");
  // Signed in: the same command marks the page from the server's cut, and the card
  // finds its entry in the local dictionary when it opens.
  const beforeMarks = onlineParseTexts.length;
  await article.goto(`${origin.replace("127.0.0.1", "localhost")}/article`);
  await article.waitForFunction(() => document.documentElement.hasAttribute("data-sb-marked"));
  await page.evaluate((tabId) => chrome.tabs.sendMessage(tabId, { command: "parsePage" }), tab.id);
  const word = article.locator(".sb-word");
  try {
    await word.waitFor({ timeout: 15000 });
  } catch (error) {
    console.error(await article.content());
    throw error;
  }
  assert.equal(onlineParseTexts.slice(beforeMarks).filter((texts) => texts.includes("ﾊﾞﾅﾅ。")).length, 1,
    `the page went to the server once: ${JSON.stringify(onlineParseTexts.slice(beforeMarks))}`);
  const annotated = await word.evaluate((element) => ({ surface: element.dataset.surface, lemma: element.dataset.lemma }));
  assert.deepEqual(annotated, { surface: "ﾊﾞﾅﾅ", lemma: "バナナ" });
  assert.equal(await article.locator("p").evaluate((element) => {
    const clone = element.cloneNode(true);
    clone.querySelectorAll("rt, rp").forEach((ruby) => ruby.remove());
    return clone.textContent;
  }), "ﾊﾞﾅﾅ。");
  await word.hover();
  await article.locator(".sb-host .sb-visible").waitFor({ timeout: 15000 });
  assert.equal(await word.getAttribute("data-lemma"), "バナナ");
  await verifyCardTheme(article, page);
  const pickedWord = await word.evaluate((element) => ({
    lemma: element.dataset.lemma, surface: element.dataset.surface, reading: element.dataset.reading, entry: element.dataset.entry,
  }));
  await article.keyboard.press("Escape");
  await article.mouse.move(0, 0);

  await verifyPageControls(context, id, article, tab.id, page);

  // The card for a marked word opens the word Shirabe named (上手い, not the
  // adverb 上手く the surface also spells), and holding the second key scans
  // the character under the pointer instead of opening the word it was cut into.
  await article.goto(`${origin.replace("127.0.0.1", "localhost")}/adverb`);
  await article.waitForFunction(() => document.documentElement.hasAttribute("data-sb-marked"));
  await page.evaluate((tabId) => chrome.tabs.sendMessage(tabId, { command: "parsePage" }), tab.id);
  const adverbWord = article.locator(".sb-word[data-lemma='上手い']");
  await adverbWord.waitFor({ timeout: 15000 });
  await adverbWord.hover();
  await article.locator(".sb-host .sb-gloss-row:visible", { hasText: "skilful" }).waitFor({ timeout: 15000 });
  await article.keyboard.press("Escape");
  await article.mouse.move(0, 0);
  const insideWord = await article.locator("p .sb-word").first().boundingBox();
  assert.ok(insideWord);
  await article.keyboard.down("Alt");
  await article.mouse.move(insideWord.x + 2, insideWord.y + insideWord.height / 2);
  await article.locator(".sb-host .sb-visible").waitFor({ timeout: 15000 });
  await article.keyboard.up("Alt");
  await article.keyboard.press("Escape");
  await article.mouse.move(0, 0);

  // Signed in, the open subtitle page marks its line from Shirabe's cut.
  await subtitlePage.locator(".asbplayer-offscreen > div").evaluate((element) => { element.textContent = "バナナ。"; });
  await subtitlePage.locator(".asbplayer-offscreen .sb-word[data-lemma='バナナ']").waitFor({ timeout: 15000 });
  if (process.env.PARITY_SAVE_API) {
    const saveApi = new URL(process.env.PARITY_SAVE_API);
    assert.equal(saveApi.protocol, "http:");
    assert.equal(saveApi.hostname, "127.0.0.1", "The save check must use an isolated local Rails server");
    assert.ok(process.env.PARITY_SAVE_TOKEN, "A local Rails API token is required for the save check");
    assert.ok(process.env.PARITY_SAVE_REFRESH_TOKEN, "A local Rails OAuth refresh token is required for the save check");
    await page.evaluate(async ({ apiBase, accessToken, refreshToken }) => {
      const { config = {} } = await chrome.storage.local.get("config");
      await chrome.storage.local.set({ config: { ...config, apiBase, accessToken, refreshToken,
        accessTokenExpiresAt: new Date(Date.now() + 3600000).toISOString() } });
    }, { apiBase: process.env.PARITY_SAVE_API, accessToken: process.env.PARITY_SAVE_TOKEN, refreshToken: process.env.PARITY_SAVE_REFRESH_TOKEN });
    await page.waitForFunction(async (apiBase) => (await chrome.runtime.sendMessage({ type: "status" })).status.apiBase === apiBase,
      process.env.PARITY_SAVE_API);
    const saved = await page.evaluate((word) => chrome.runtime.sendMessage({ type: "save", ...word, key: "installed-parity-save" }), pickedWord);
    assert.equal(saved.ok, true, JSON.stringify(saved));
    assert.equal(saved.result.created, true);
    console.log(JSON.stringify({ savedPickedEntry: pickedWord.entry }));

    // Known, Ignore and each undo, through the installed worker, each checked
    // against what the server itself now says about the word.
    if (process.env.PARITY_STUDY_WORD) {
      const word = JSON.parse(process.env.PARITY_STUDY_WORD);
      const serverState = async () => {
        const answer = await fetch(new URL("/api/v1/srs/states/lookup", saveApi), {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.PARITY_SAVE_TOKEN}` },
          body: JSON.stringify({ words: [word.lemma] }),
        });
        assert.equal(answer.status, 200, await answer.clone().text());
        return (await answer.json()).states[0].state;
      };
      const write = (message) => page.evaluate((request) => chrome.runtime.sendMessage(request), message);
      const steps = [
        [{ type: "markKnown", ...word, key: "installed-parity-known" }, "retired"],
        [{ type: "unmarkKnown", ...word }, "none"],
        [{ type: "ignore", lemma: word.lemma, reading: word.reading, key: "installed-parity-ignore" }, "ignored"],
        [{ type: "unignore", lemma: word.lemma, reading: word.reading }, "none"],
      ];
      const states = [];
      for (const [message, expected] of steps) {
        const answer = await write(message);
        assert.equal(answer.ok, true, JSON.stringify(answer));
        if (answer.details) assert.equal(answer.details.state, expected, `${message.type} answered the word's new state`);
        assert.equal(await serverState(), expected, `after ${message.type} the server reads the word as ${expected}`);
        states.push(`${message.type}:${expected}`);
      }
      console.log(JSON.stringify({ studyWrites: states }));
    }
  }
  console.log(JSON.stringify({ extension: id, profile, installed: true, marked: marked.definition.entry, lookup: lookup.definition.entry, annotated,
    adverb: { popup: true },
    connectedParse: { entry: pickedWord.entry, lemma: pickedWord.lemma },
    personalStack: { entry: personalLookup.definition.entry, authorized: privateDownloadAuthorized } }));
} finally {
  await context?.close();
  server.close();
}
