import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createReadStream, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cmd } from "web-ext";
import { gzipSync } from "node:zlib";

const sourceDir = resolve("dist/verify/firefox");
const artifactsDir = mkdtempSync(join(tmpdir(), "shirabe-firefox-install-"));
const profileDir = process.env.FIREFOX_TEST_PROFILE;
const reuseProfile = process.env.FIREFOX_REUSE_PROFILE === "1";
if (reuseProfile) assert.ok(profileDir, "FIREFOX_REUSE_PROFILE requires FIREFOX_TEST_PROFILE");
const packDir = process.argv[2] && resolve(process.argv[2]);
const pack = packDir && JSON.parse(readFileSync(join(packDir, "manifest.json"), "utf8"));
const personalStackFingerprint = "b".repeat(16);
const personalSources = [
  { dictionary: "my-kokugo", languages: ["ja"], reveal: "hover" },
  { dictionary: "jmdict", languages: ["en"], reveal: "show" },
];
const personalArchive = gzipSync([
  { type: "header", schemaVersion: 7, languages: ["jpn"], source: "Shirabe private dictionary" },
  { type: "term", id: "my-kokugo:banana", dictionary: "my-kokugo", headword: "バナナ",
    expressions: [{ text: "バナナ", script: "kana", common: true, tags: [] }],
    readings: [{ text: "バナナ", kind: "kana" }],
    senses: [{ glosses: { jpn: ["バショウ科の果物"] }, partsOfSpeech: ["n"], fields: [], misc: [], dialects: [], restrictions: [] }],
  },
].map((row) => JSON.stringify(row)).join("\n") + "\n");
const personalPack = pack && { ...pack, kind: "overlay", contentRevision: "firefox-personal-overlay",
  artifact: "personal.ndjson.gz", bytes: personalArchive.byteLength,
  sha256: createHash("sha256").update(personalArchive).digest("hex"),
  counts: { terms: 1, kanji: 0, sentences: 0 }, languages: ["jpn"],
  dictionaries: [{ slug: "my-kokugo", version: "1", languages: ["jpn"] }], modifications: [], sources: [] };
let web;
if (packDir && (!reuseProfile || process.env.FIREFOX_PARITY_WEB_OUTPUT)) {
  const output = process.env.FIREFOX_PARITY_WEB_OUTPUT ?? join(artifactsDir, "web.json");
  if (!process.env.FIREFOX_PARITY_WEB_OUTPUT) execFileSync("bin/rails", ["runner", "script/export_search_parity.rb"], {
    cwd: process.env.SHIRABE_PATH ?? "../shirabe", stdio: "inherit",
    env: { ...process.env, PARITY_PACK_DIR: packDir, PARITY_WEB_OUTPUT: output,
      PARITY_DICTIONARIES: pack.dictionaries.filter(({ slug }) => ["jmdict", "jmnedict"].includes(slug)).map(({ slug }) => slug).join(",") },
  });
  web = JSON.parse(readFileSync(output, "utf8"));
  assert.equal(web.pack.sha256, pack.sha256);
}
let server;
let origin;
let servePack = false;
if (packDir) {
  server = createServer((request, response) => {
    response.setHeader("Access-Control-Allow-Origin", "*");
    if (request.url.endsWith("/current")) {
      if (!servePack) {
        response.writeHead(503).end();
        return;
      }
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ ...pack, downloadUrl: `${origin}/dictionary.gz` }));
    } else if (request.url === "/article") {
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.end('<!doctype html><html lang="ja"><meta charset="utf-8"><title>Lookup check</title><body><p>ギターが弾けた。</p></body></html>');
    } else if (request.url === "/subtitle") {
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.end('<!doctype html><html lang="ja"><meta charset="utf-8"><title>Subtitle check</title><body><div class="asbplayer-offscreen"><div>ギターが弾けた。</div></div></body></html>');
    } else if (request.url === "/api/v1/dictionary-packs") {
      assert.equal(request.headers.authorization, "Bearer installed-token");
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ dictionaryStack: { fingerprint: personalStackFingerprint, sources: personalSources },
        packs: [{ ...pack, kind: "base", downloadUrl: `${origin}/dictionary.gz` },
          { ...personalPack, downloadUrl: `${origin}/private.gz` }], pendingPacks: [] }));
    } else if (request.url === "/api/v1/me") {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ user: { displayName: "Reader" }, entitlement: { srs: true } }));
    } else if (request.url === "/api/v1/dictionary-stack") {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ dictionaryStack: { fingerprint: personalStackFingerprint, sources: personalSources } }));
    } else if (request.url === "/api/v1/dictionaries") {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ dictionaries: [
        { slug: "my-kokugo", name: "私の国語辞典", kind: "definition", languages: ["ja"] },
        { slug: "jmdict", name: "JMdict", kind: "definition", languages: ["en"] },
      ] }));
    } else if (request.url === "/dictionary.gz") {
      response.setHeader("Content-Type", "application/gzip");
      createReadStream(join(packDir, pack.artifact)).pipe(response);
    } else if (request.url === "/private.gz") {
      assert.equal(request.headers.authorization, "Bearer installed-token");
      response.setHeader("Content-Type", "application/gzip");
      response.end(personalArchive);
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
}
let runner;
try {
  execFileSync(process.execPath, ["build.mjs", "firefox", "--outdir=dist/verify/firefox", ...(origin ? [`--api=${origin}`] : [])], { stdio: "inherit" });
  const manifest = JSON.parse(readFileSync(join(sourceDir, "manifest.json"), "utf8"));
  if (packDir) {
    manifest.host_permissions.push("http://127.0.0.1/*", "http://localhost/*");
    writeFileSync(join(sourceDir, "manifest.json"), JSON.stringify(manifest));
  }
  runner = await cmd.run({
    sourceDir, artifactsDir, target: ["firefox-desktop"],
    firefox: process.env.FIREFOX_BINARY ?? (process.platform === "darwin" ? "/Applications/Firefox.app/Contents/MacOS/firefox" : "firefox"),
    ...(profileDir ? { firefoxProfile: profileDir, profileCreateIfMissing: true, keepProfileChanges: true } : {}),
    args: ["-headless"], noReload: true, noInput: true, startUrl: ["about:blank"],
  });
  const firefox = runner.extensionRunners[0].remoteFirefox;
  const originalRequest = firefox.client.request.bind(firefox.client);
  firefox.client.request = async (packet) => {
    let timer;
    try {
      return await Promise.race([
        originalRequest(packet),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Firefox request timed out: ${typeof packet === "string" ? packet : packet.type}`)), 15000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const addon = await firefox.getInstalledAddon(manifest.browser_specific_settings.gecko.id);
  assert.equal(addon.id, manifest.browser_specific_settings.gecko.id);
  assert.equal(addon.name, manifest.name);
  const watcher = await firefox.client.request({ to: addon.actor, type: "getWatcher" });
  const client = firefox.client;
  const handleMessage = client._handleMessage.bind(client);
  client._handleMessage = (packet) => {
    if (["target-available-form", "target-destroyed-form", "evaluationResult", "resources-available-array"].includes(packet.type)) {
      client.emit("firefox-event", packet);
    } else handleMessage(packet);
  };
  const nextEvent = (type, accepts = () => true) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      client.off("firefox-event", receive);
      reject(new Error(`Firefox did not emit ${type}`));
    }, 15000);
    function receive(packet) {
      if (packet.type !== type || !accepts(packet)) return;
      clearTimeout(timer);
      client.off("firefox-event", receive);
      resolve(packet);
    }
    client.on("firefox-event", receive);
  });
  const available = nextEvent("target-available-form", (packet) => packet.target.url.startsWith("moz-extension://"));
  await client.request({ to: watcher.actor, type: "watchTargets", targetType: "frame" });
  const { target } = await available;
  const evaluate = async (frame, text) => {
    const completed = nextEvent("evaluationResult", (packet) => packet.from === frame.consoleActor);
    await client.request({ to: frame.consoleActor, type: "evaluateJSAsync", text });
    const result = await completed;
    assert.ok(!result.hasException, result.exceptionMessage);
    return result.result;
  };
  assert.equal(await evaluate(target, "browser.runtime.getManifest().version"), manifest.version);
  const optionsAvailable = nextEvent("target-available-form", (packet) => packet.target.url.endsWith("/options/options.html"));
  await evaluate(target, 'browser.tabs.create({url: browser.runtime.getURL("options/options.html")}); true');
  const { target: options } = await optionsAvailable;
  const resolveInPage = async (expression) => {
    await evaluate(options, `globalThis.__parityStatus = undefined; (${expression}).then(value => globalThis.__parityStatus = JSON.stringify({value}), error => globalThis.__parityStatus = JSON.stringify({error: String(error)})); true`);
    const deadline = Date.now() + (packDir ? 90000 : 15000);
    while (Date.now() < deadline) {
      const length = await evaluate(options, 'typeof globalThis.__parityStatus === "string" ? globalThis.__parityStatus.length : 0');
      if (typeof length === "number" && length > 0) {
        let serialized = "";
        for (let offset = 0; offset < length; offset += 8000) {
          const chunk = await evaluate(options, `globalThis.__parityStatus.slice(${offset}, ${offset + 8000})`);
          assert.equal(typeof chunk, "string");
          serialized += chunk;
        }
        const result = JSON.parse(serialized);
        assert.equal(result.error, undefined, result.error);
        return result.value;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("Firefox evaluation timed out");
  };
  if (packDir) console.log(JSON.stringify({ articlePermission: await resolveInPage(
    'browser.permissions.contains({origins: ["http://localhost/*"]})') }));
  const technicalDataPermission = await resolveInPage('browser.permissions.contains({data_collection: ["technicalAndInteraction"]})');
  assert.equal(typeof technicalDataPermission, "boolean");
  console.log(JSON.stringify({ technicalDataPermission }));
  const message = (request) => resolveInPage(`browser.runtime.sendMessage(${JSON.stringify(request)})`);
  assert.equal(await resolveInPage('Promise.resolve("あ".repeat(20000))'), "あ".repeat(20000));
  const status = await message({ type: "dictionaryStatus" });
  assert.equal(status?.ok, true);
  assert.equal(status.type, "dictionaryStatus");
  assert.equal(status.dictionary.installed, reuseProfile);
  if (reuseProfile && process.env.FIREFOX_TEST_OVERLAY === "1") {
    assert.ok(!status.dictionary.activeSources.includes("my-kokugo:ja"),
      "FIREFOX_TEST_OVERLAY requires an installed public-only profile");
  }
  console.log(JSON.stringify({ messageHandler: true }));
  if (reuseProfile) {
    const started = performance.now();
    const scanned = await message({ type: "lookup", query: "食べました。" });
    console.log(JSON.stringify({ restartColdLookupMs: Math.round(performance.now() - started),
      revision: status.dictionary.revision }));
    assert.equal(scanned.ok, true, JSON.stringify(scanned));
    assert.equal(scanned.definition?.entry, "jmdict:1358280");
    const marked = await message({ type: "lookupWord", surface: "食べました", lemma: "食べる", reading: "タベマシタ" });
    assert.equal(marked.ok, true, JSON.stringify(marked));
    assert.equal(marked.definition?.entry, "jmdict:1358280");
    const subtitleUrl = `${origin.replace("127.0.0.1", "localhost")}/subtitle`;
    const subtitle = await resolveInPage(`browser.tabs.create({url: ${JSON.stringify(subtitleUrl)}})`);
    const navigationDeadline = Date.now() + 15000;
    let subtitleLoaded = false;
    while (Date.now() < navigationDeadline) {
      const tab = await resolveInPage(`browser.tabs.get(${subtitle.id})`);
      if (tab.url === subtitleUrl && tab.status === "complete") { subtitleLoaded = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(subtitleLoaded, true, "Firefox subtitle navigation timed out");
    const inSubtitle = (body) => resolveInPage(`browser.scripting.executeScript({target: {tabId: ${subtitle.id}}, func: () => {${body}}}).then(results => results[0].result)`);
    // Signed out, a subtitle is left as the page drew it: nothing cuts it here.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await inSubtitle('document.querySelector(".asbplayer-offscreen > div").textContent = "上手く。"; return true;');
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal(await inSubtitle('return document.querySelectorAll(".sb-word").length'), 0, "signed-out subtitles stay plain");
    console.log(JSON.stringify({ signedOutSubtitlePlain: true }));
    if (process.env.FIREFOX_TEST_OVERLAY === "1") {
      await resolveInPage(`browser.storage.local.get("config").then(({config = {}}) => browser.storage.local.set({config: {...config,
        apiBase: ${JSON.stringify(origin)}, accessToken: "installed-token", refreshToken: "installed-refresh",
        accessTokenExpiresAt: new Date(Date.now() + 3600000).toISOString(), accountCheckedAt: "",
        scopes: ["user:profile:read", "user:dictionary:read", "user:preferences:read"],
        dictionaryStackFingerprint: ${JSON.stringify(personalStackFingerprint)}}}))`);
      assert.equal((await message({ type: "status" })).status.connected, true);
      servePack = true;
      const installation = await message({ type: "installDictionary" });
      assert.equal(installation.ok, true, JSON.stringify(installation));
      const installedDeadline = Date.now() + 90000;
      let installedOverlay = false;
      while (Date.now() < installedDeadline) {
        const dictionary = (await message({ type: "dictionaryStatus" })).dictionary;
        assert.equal(dictionary.error, null, dictionary.error);
        if (dictionary.stackFingerprint === personalStackFingerprint && dictionary.activeSources.includes("my-kokugo:ja")) {
          installedOverlay = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.equal(installedOverlay, true, "Firefox personal dictionary installation timed out");
      const personal = await message({ type: "lookup", query: "バナナ" });
      assert.equal(personal.ok, true, JSON.stringify(personal));
      assert.equal(personal.definition?.entry, "my-kokugo:banana");
      const personalWord = await message({ type: "lookupWord", surface: "バナナ", lemma: "バナナ" });
      assert.equal(personalWord.definition?.entry, "my-kokugo:banana", "a marked word opens the reader's own dictionary first");
      console.log(JSON.stringify({ personalOverlayLookups: true }));
    }
  } else if (packDir) {
    await resolveInPage(`browser.storage.local.set({config: {apiBase: ${JSON.stringify(origin)}, errorReports: false, scanModifier: "none", popupHideAutomatically: false}})`);
    assert.equal((await message({ type: "status" })).status.apiBase, origin);
    console.log(JSON.stringify({ apiBase: origin }));
    servePack = true;
    const installationStarted = performance.now();
    const installation = await message({ type: "installDictionary" });
    assert.equal(installation.ok, true, JSON.stringify(installation));
    const deadline = Date.now() + 300000;
    let installed = false;
    let stage;
    while (Date.now() < deadline) {
      const state = (await message({ type: "dictionaryStatus" })).dictionary;
      assert.equal(state.error, null, state.error);
      installed = state.installed;
      if (state.stage !== stage) {
        stage = state.stage;
        console.log(JSON.stringify({ stage, progress: state.progress }));
      }
      if (state.stage === "Preparing dictionary search") {
        assert.equal(state.installed, false, "the new pack must stay inactive during cleanup");
      }
      if (installed) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.equal(installed, true, "Firefox dictionary installation timed out");
    console.log(JSON.stringify({ installationMs: Math.round(performance.now() - installationStarted), bytes: pack.bytes, terms: pack.counts.terms }));
    const dictionary = (await message({ type: "dictionaryStatus" })).dictionary;
    assert.equal(dictionary.revision, pack.contentRevision);
    assert.equal(dictionary.terms, pack.counts.terms);
    if (process.env.PROFILE_FIRST_PARSE_DELAY_MS) await new Promise((resolve) =>
      setTimeout(resolve, Number(process.env.PROFILE_FIRST_PARSE_DELAY_MS)));
    if (process.env.PROFILE_FIRST_PARSE) await evaluate(target, `
      globalThis.__readerIdbReads = [];
      const original = IDBIndex.prototype.getAll;
      IDBIndex.prototype.getAll = function (...args) {
        const started = performance.now();
        const request = original.apply(this, args);
        request.addEventListener("success", () => globalThis.__readerIdbReads.push({
          index: this.name, key: String(args[0]?.lower ?? args[0] ?? "").slice(-24),
          ms: Math.round(performance.now() - started), count: request.result?.length ?? 0,
        }));
        return request;
      };
      true
    `);
    const coldScanStarted = performance.now();
    const scanned = await message({ type: "lookup", query: "上手く弾けた。" });
    const coldScanMs = Math.round(performance.now() - coldScanStarted);
    console.log(JSON.stringify({ coldScanMs }));
    if (process.env.PROFILE_FIRST_PARSE) assert.ok(coldScanMs < 5_000, `first lookup waited ${coldScanMs} ms after installation`);
    if (process.env.PROFILE_FIRST_PARSE) console.log(JSON.stringify({ idbFirstLookup: JSON.parse(await evaluate(target,
      'JSON.stringify({count: globalThis.__readerIdbReads.length, slowest: [...globalThis.__readerIdbReads].sort((a, b) => b.ms - a.ms).slice(0, 20), totalMs: globalThis.__readerIdbReads.reduce((sum, row) => sum + row.ms, 0)})')) }));
    assert.equal(scanned.ok, true, JSON.stringify(scanned));
    assert.equal(scanned.definition?.entry, "jmdict:1310490");
    const warmScanStarted = performance.now();
    const warm = await message({ type: "lookup", query: "上手く弾けた。" });
    console.log(JSON.stringify({ warmScanMs: Math.round(performance.now() - warmScanStarted) }));
    assert.equal(warm.ok, true, JSON.stringify(warm));
    const coldLookupStarted = performance.now();
    const firstLookup = await message({ type: "lookupEntry", entry: "jmdict:1419370", surface: "弾けた" });
    console.log(JSON.stringify({ coldLookupMs: Math.round(performance.now() - coldLookupStarted) }));
    assert.equal(firstLookup.ok, true, JSON.stringify(firstLookup));
    assert.equal(firstLookup.definition?.entry, "jmdict:1419370");
    const wordRequest = { type: "lookupWord", surface: "弾けた", lemma: "弾く", reading: "ヒケタ" };
    const wordLookupStarted = performance.now();
    const wordLookup = await message(wordRequest);
    console.log(JSON.stringify({ wordLookupMs: Math.round(performance.now() - wordLookupStarted), alternativeCount: wordLookup.alternatives?.length }));
    assert.equal(wordLookup.ok, true, JSON.stringify(wordLookup));
    assert.equal(wordLookup.definition?.entry, "jmdict:1419370");
    const warmWordStarted = performance.now();
    const warmWord = await message(wordRequest);
    console.log(JSON.stringify({ warmWordMs: Math.round(performance.now() - warmWordStarted) }));
    assert.equal(warmWord.ok, true, JSON.stringify(warmWord));
    const articleUrl = `${origin.replace("127.0.0.1", "localhost")}/article`;
    const article = await resolveInPage(`browser.tabs.create({url: ${JSON.stringify(articleUrl)}})`);
    const navigationDeadline = Date.now() + 15000;
    let articleLoaded = false;
    while (Date.now() < navigationDeadline) {
      const tab = await resolveInPage(`browser.tabs.get(${article.id})`);
      if (tab.url === articleUrl && tab.status === "complete") { articleLoaded = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(articleLoaded, true, "Firefox article navigation timed out");
    const inArticle = (body) => resolveInPage(`browser.scripting.executeScript({target: {tabId: ${article.id}}, func: () => {${body}}}).then(results => results[0].result)`);
    const waitForArticle = async (body, timeoutMs = packDir ? 90000 : 15000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const result = await inArticle(body);
        if (result) return result;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const state = await inArticle('const host = document.querySelector(".sb-host"); const root = host?.shadowRoot; return {visibility: document.visibilityState, html: document.body.innerHTML.slice(0, 1500), marked: document.documentElement.hasAttribute("data-sb-marked"), popupClass: root?.querySelector(".sb-popup")?.className, content: root?.querySelector(".sb-popup-content")?.textContent?.slice(0, 500)};');
      throw new Error(`Firefox article check timed out: ${body}; ${JSON.stringify(state)}`);
    };
    await waitForArticle('return document.documentElement.hasAttribute("data-sb-marked");');
    await resolveInPage(`browser.tabs.sendMessage(${article.id}, {command: "parsePage"}).then(() => true)`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal(await inArticle('return document.querySelectorAll(".sb-word").length'), 0, "a signed-out page parse marks nothing");
    console.log(JSON.stringify({ signedOutArticlePlain: true }));
    const queries = web.rows;
    for (const row of queries) {
      assert.deepEqual(row.languages, ["en"], "Firefox lookup check currently uses the English gloss stack");
      const result = await message({ type: "lookup", query: row.query });
      if (row.offlineError) {
        assert.equal(result.code, "OFFLINE_LOOKUP_UNAVAILABLE", row.query);
      } else {
        assert.equal(result.ok, true, JSON.stringify({ query: row.query, result }));
        assert.ok(row.leaders.includes(row.web[0]?.headword), JSON.stringify({ query: row.query, web: row.web[0] }));
        assert.equal(result.definition?.entry, row.web[0]?.entry, row.query);
        if (row.leader_entries) assert.ok(row.leader_entries.includes(result.definition.entry), row.query);
      }
    }
    console.log(JSON.stringify({ sharedLookupCases: queries.length, passed: true }));
    console.log(JSON.stringify({ realDictionary: true, scanned: scanned.definition?.entry }));
  }
  console.log(JSON.stringify({ installed: true, browser: "firefox", id: addon.id, name: addon.name, messageHandler: true }));
} finally {
  await runner?.exit();
  server?.closeAllConnections();
  server?.close();
}
