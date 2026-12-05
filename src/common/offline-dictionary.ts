import { convertVariants } from "kanji-processor";
import { deinflect, displayInflections, inflectionLabel, matchesPos, posConditionFlags, type Deinflection } from "./deinflect.js";
import { searchReadings } from "./romaji.js";
import { posChips, tagChips } from "./jmdict-tags.js";
import { GLOSS_TAGS, glossLanguagesFrom, uiLanguagesFrom, withEnglishFallback, type GlossLanguage } from "@shirabe-org/card/word-card/languages";
import type { Definition, GlossRow, Sense, SenseChip, SenseScope, SenseXref, SourceHeadword, SourceTag } from "./types.js";
import { sha256 as createSha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { createShirabeClient } from "@shirabe-org/api";

declare const __EXTENSION_VERSION__: string;

// The physical name carries a schema suffix so a machine holding an earlier
// dev-built database opens a clean one rather than a shape this code cannot
// read. Superseded databases are not migrated: a generation is rebuilt from the
// pack, which is always re-downloadable.
const PUBLIC_DB_NAME = "shirabe-offline-dictionary-public-v1";
const PRIVATE_DB_NAME = "shirabe-offline-dictionary-private-v1";
const DB_VERSION = 2;
const SUPPORTED_SCHEMA = 7;
const MINIMUM_PACK_RECIPE = 15;
// Longest term a hover lookup probes from the caret: the scanner's caret window
// (dom-text.ts `maxChars`) mirrors it, and it covers long compounds and expressions.
const MAX_SCAN_CHARS = 32;
const IMPORT_BATCH = 2_000;

export type PackManifest = {
  schemaVersion: number;
  buildRecipeVersion: number;
  minimumExtensionVersion: string;
  contentRevision: string;
  builtAt: string;
  artifact: string;
  compression: "gzip";
  mediaType: "application/x-ndjson";
  bytes: number;
  sha256: string;
  counts: { terms: number; kanji: number; sentences: number };
  languages: string[];
  dictionaries: Array<{ slug: string; version?: string | null; languages?: string[] }>;
  modifications: string[];
  sources: Array<{ name: string; url: string; license: string; licenseUrl?: string }>;
  downloadUrl: string;
  // How to NAME a pronunciation clip. The pack used to carry a pre-hashed URL on
  // every pitch row, 40% of the download, and random hex compresses to nothing.
  // So it now ships the recipe once and we hash the same input the server does
  // (`Audio::Clip#digest`): reading · accent · speaker · engine · salt. None of it
  // is secret (the pack published every URL it named, against a public-read
  // bucket), and it arrives as data so a change is a pack rebuild, not a release.
  audio: {
    baseUrl: string;
    path: string;
    extension: string;
    separator: string;
    engineVersion: number;
    salt: string;
    defaultVoice: string;
    voices: Record<string, number>;
  };
};

export type DictionaryStackManifest = {
  dictionaryStack: {
    fingerprint: string;
    sources: Array<{ dictionary: string; languages: string[]; reveal: "show" | "hover" }>;
  };
  packs: Array<PackManifest & { kind: "base" | "overlay" }>;
  pendingPacks: string[];
};

type ActiveStack = { stackFingerprint: string; dictionaries: string[];
  dictionaryReveal: Record<string, "show" | "hover">; dictionaryNames: Record<string, string>;
  selected?: boolean };

type InstalledStack = ActiveStack & { privateRevision: string | null };
type InstalledPrivatePack = { generation: string; manifest: PackManifest };
type DictionarySyncState = {
  scope: "public" | "account";
  inProgress: boolean;
  targets: PackManifest[];
  pendingPacks: string[];
  retryAt: string | null;
  lastSyncedAt: string | null;
  failures: number;
  error: string | null;
};
export type DictionaryPackStatus = {
  slug: string;
  enabled: boolean;
  revision: string | null;
  state: "ready" | "building" | "updating" | "error";
  terms: number;
};

export type DictionaryStatus = {
  installed: boolean;
  revision: string | null;
  publicRevision: string | null;
  activeSources: string[];
  stackFingerprint: string | null;
  builtAt: string | null;
  bytes: number;
  terms: number;
  kanji: number;
  installing: boolean;
  progress: number;
  stage: string | null;
  error: string | null;
  storageBytes: number | null;
  sources: PackManifest["sources"];
  availableDictionaries: Array<{ slug: string; name: string; languages: string[] }>;
  lastCheckedAt: string | null;
  lastSyncedAt: string | null;
  retryAt: string | null;
  pendingPacks: string[];
  packs: DictionaryPackStatus[];
  preferencesPending?: boolean;
};

class DictionarySyncError extends Error {
  readonly retryAt: string | null;
  constructor(message: string, response?: Response) {
    super(message);
    this.retryAt = retryAfter(response?.headers.get("Retry-After"));
  }
}

function retryAfter(value?: string | null): string | null {
  if (!value) return null;
  const when = /^\d+$/.test(value) ? Date.now() + Number(value) * 1000 : Date.parse(value);
  return Number.isFinite(when) ? new Date(Math.max(Date.now() + 60_000, when)).toISOString() : null;
}

export class DictionaryNotInstalledError extends Error {
  constructor(operation: "look up words") {
    super(`Install the Shirabe dictionary to ${operation} offline.`);
    this.name = "DictionaryNotInstalledError";
  }
}

export class OfflineLookupUnavailableError extends Error {
  constructor(readonly reason: "meaning" | "entry") {
    super(reason === "meaning" ? "Meaning search is available online." : "Not available in this dictionary.");
    this.name = "OfflineLookupUnavailableError";
  }
}

type OfflineSense = {
  glosses: Record<string, string[]>;
  glossTitles?: Record<string, Array<string | null>>;
  usages?: Record<string, Array<{ text: string; title?: string }>>;
  label?: string;
  depth?: number;
  partsOfSpeech: string[];
  fields: string[];
  misc: string[];
  dialects: string[];
  restrictions: string[];
  // Both absent on the senses that have neither, which is most of them.
  // `notes` is per language because a note is written in one ("usu. in kana" is
  // not Spanish); a cross reference points at a Japanese word either way.
  notes?: Record<string, string[]>;
  xrefs?: Array<{ kind: string; text: string; reading?: string; label?: string }>;
  sourceTags?: SourceTag[];
  scopedTags?: Array<{ category: string; code: string; scope: SenseScope }>;
};

type OfflineTerm = {
  type: "term";
  id: string;
  dictionary: string;
  headword: string;
  expressions: Array<{ text: string; script: string; common: boolean; tags: string[]; inflectionClass?: string }>;
  // `appliesTo` carries JMdict's per-writing restriction, present only when it
  // narrows: よいてんき spells 良い天気 and よい天気, but never いい天気.
  readings: Array<{ text: string; kind: string; appliesTo?: string[] }>;
  senses: OfflineSense[];
  sourceHeadwords?: SourceHeadword[];
  pitch?: Array<{ text: string; reading: string; downstep: number }>;
  frequencies?: Array<{ source: string; text: string; reading: string | null; rank: number }>;
  // Sentence record ids ("tatoeba:tatoeba_1297"), most representative first.
  examples?: string[];
  jlpt?: number | null;
};

type OfflineKanji = {
  type: "kanji";
  id: string;
  char: string;
  readings: Record<string, string[]>;
  meanings: Record<string, string[]>;
  strokes?: number;
  grade?: number;
  jlpt?: number;
  frequency?: number;
};

// A Tatoeba example, stored once and cited by every term it illustrates.
//
// `tokens` is the cut the site read this line with, shipped in the pack so the
// example shows the same words in the same places as on the website. Optional:
// a pack built before recipe 10 has none, and the renderer falls back to the
// plain string.
type OfflineSentenceToken = { surface: string; reading?: string; lemma?: string; pos?: string };

type OfflineSentence = {
  type: "sentence";
  id: string;
  japanese: string;
  translations: Record<string, string>;
  tokens?: OfflineSentenceToken[];
};

type Stored<T> = T & { pk: string; generation: string };
type Candidate = { text: string; reasons: string[]; processingCost?: number; emphasisRepair?: boolean; deinflection?: Deinflection };
type LookupHit = { term: Stored<OfflineTerm>; candidate: Candidate; prefixLength: number; surface: string };

class BoundedCache<V> {
  private values = new Map<string, V>();

  constructor(private max: number) {}

  get(key: string): V | undefined {
    const value = this.values.get(key);
    if (value === undefined) return;
    this.values.delete(key);
    this.values.set(key, value);
    return value;
  }

  set(key: string, value: V): void {
    this.values.delete(key);
    this.values.set(key, value);
    if (this.values.size > this.max) this.values.delete(this.values.keys().next().value as string);
  }

  clear(): void {
    this.values.clear();
  }
}

let installPromise: Promise<PackManifest> | null = null;
let installController: AbortController | null = null;
let installProgress = 0;
let installStage: string | null = null;
let installError: string | null = null;
let installApiBase: string | null = null;
let installAuthorization: string | undefined;
let publicDatabasePromise: Promise<IDBDatabase> | null = null;
let privateDatabasePromise: Promise<IDBDatabase> | null = null;
let privateDatabaseAbsent = false;
let publicGenerationCache: string | undefined | null = null;
let privatePacksCache: InstalledPrivatePack[] | null = null;
let audioRecipeCache: PackManifest["audio"] | null | undefined = undefined;
let activeStackCache: ActiveStack | null = null;
let privateActivationEpoch = 0;
let keepAliveTimer: ReturnType<typeof setInterval> | null = null;
let lastSnapshotWrite = 0;
const lookupProbeCache = new BoundedCache<Array<Stored<OfflineTerm>>>(4_000);

// Survives popup close and brief MV3 worker restarts so reopening the action
// can show the in-progress bar instead of the idle Install button.
const INSTALL_STATE_KEY = "dictionaryInstallState";
type InstallStateSnapshot = {
  installing: boolean;
  progress: number;
  stage: string | null;
  error: string | null;
  apiBase: string | null;
  updatedAt: number;
};

export async function dictionaryStatus(): Promise<DictionaryStatus> {
  let db: IDBDatabase;
  try {
    db = await openPublicDatabase();
  } catch (error) {
    throw tracedError(`IndexedDB open failed for ${PUBLIC_DB_NAME} v${DB_VERSION}`, error);
  }
  let active: string | undefined;
  let manifest: PackManifest | undefined;
  let stack: ActiveStack | undefined;
  let lastCheckedAt: string | undefined;
  try {
    [active, manifest, stack, lastCheckedAt] = await Promise.all([
      activePublicGeneration(db), meta<PackManifest>(db, "manifest"), storedActiveStack(), meta<string>(db, "lastUpdateCheck"),
    ]);
  } catch (error) {
    throw tracedError(`IndexedDB metadata read failed; stores=${Array.from(db.objectStoreNames).join(",")}`, error);
  }
  const publicRevision = manifest?.contentRevision ?? null;
  stack ??= manifest ? publicStack(manifest) : undefined;
  const privateManifest = await activePrivateManifest();
  const installedStack = await installedActiveStack();
  const sync = await meta<DictionarySyncState>(db, "syncState");
  const privateDb = await privateDatabaseIfPresent();
  const personalPacks = privateDb ? await installedPrivatePacks(privateDb) : [];
  const installed = [manifest, ...personalPacks.map((pack) => pack.manifest)].filter((pack): pack is PackManifest => !!pack);
  const targets = sync?.targets ?? installed;
  const slugs = [...new Set([...targets.flatMap((pack) => pack.dictionaries.map(({ slug }) => slug)), ...(sync?.pendingPacks ?? [])])];
  if (manifest && privateManifest) {
    manifest = combinedManifest([manifest, privateManifest], `${manifest.contentRevision}.${privateManifest.contentRevision}`, "dictionary-stack.ndjson.gz");
  }
  const estimate = await navigator.storage?.estimate?.().catch((error) => {
    console.error("[Shirabe dictionary] storage estimate failed", error);
    return undefined;
  });
  const snapshot = installPromise ? null : await readInstallSnapshot();
  const installing = installPromise != null || !!snapshot?.installing;
  return {
    installed: !!active && !!manifest,
    revision: manifest?.contentRevision ?? null,
    publicRevision,
    activeSources: stack?.dictionaries ?? [],
    stackFingerprint: installedStack?.stackFingerprint ?? publicRevision,
    builtAt: manifest?.builtAt ?? null,
    bytes: manifest?.bytes ?? 0,
    terms: manifest?.counts.terms ?? 0,
    kanji: manifest?.counts.kanji ?? 0,
    installing,
    progress: installPromise ? installProgress : (snapshot?.progress ?? installProgress),
    stage: installPromise ? installStage : (snapshot?.stage ?? installStage),
    error: installPromise ? installError : (sync?.error ?? snapshot?.error ?? installError),
    storageBytes: estimate?.usage ?? null,
    sources: manifest?.sources ?? [],
    availableDictionaries: [
      ...installed.flatMap((pack) => pack.dictionaries.filter(({ slug }) => slug !== "kanjidic").map((dictionary) => ({
        slug: dictionary.slug,
        name: stack?.dictionaryNames[dictionary.slug] ?? ({ jmdict: "JMdict", jmnedict: "JMnedict" } as Record<string, string>)[dictionary.slug] ?? dictionary.slug,
        languages: dictionary.languages ?? pack.languages,
      }))),
      ...(sync?.pendingPacks ?? []).filter((slug) => !installed.some((pack) => pack.dictionaries.some((dictionary) => dictionary.slug === slug))).map((slug) => ({
        slug, name: stack?.dictionaryNames[slug] ?? slug,
        languages: glossLanguagesFrom((stack?.dictionaries ?? []).filter((source) => source.startsWith(`${slug}:`)).map((source) => source.split(":")[1]!)),
      })),
    ],
    lastCheckedAt: lastCheckedAt ?? null,
    lastSyncedAt: sync?.lastSyncedAt ?? null,
    retryAt: sync?.retryAt ?? null,
    pendingPacks: sync?.pendingPacks ?? [],
    packs: slugs.map((slug) => {
      const current = installed.find((pack) => pack.dictionaries.some((dictionary) => dictionary.slug === slug));
      const target = targets.find((pack) => pack.dictionaries.some((dictionary) => dictionary.slug === slug));
      const building = sync?.pendingPacks.includes(slug);
      const ready = !!current && !!target && current.contentRevision === target.contentRevision && current.sha256 === target.sha256;
      return { slug, enabled: slug === "kanjidic" || !!stack?.dictionaries.some((source) => source.split(":")[0] === slug),
        revision: current?.contentRevision ?? null, terms: current?.counts.terms ?? 0,
        state: building ? "building" : ready ? "ready" : sync?.error ? "error" : "updating" };
    }),
  };
}

export async function resumeInterruptedDictionaryInstall(apiBase: string, authorization?: string): Promise<void> {
  if (installPromise) { await installPromise; return; }
  const snapshot = await readInstallSnapshot();
  if (!snapshot?.installing) return;
  if (snapshot.apiBase && snapshot.apiBase !== apiBase) { await clearInstallSnapshot(); return; }
  await installDictionary(apiBase, authorization);
}

export async function checkDictionaryUpdate(apiBase: string, authorization?: string, current = () => true,
  expectedFingerprint?: string): Promise<void> {
  const db = await openPublicDatabase();
  const [active, sync, installed, last] = await Promise.all([
    activePublicGeneration(db), meta<DictionarySyncState>(db, "syncState"), installedActiveStack(), meta<string>(db, "lastUpdateCheck"),
  ]);
  if (!current() || (sync?.retryAt && Date.parse(sync.retryAt) > Date.now())) return;
  const changed = !!expectedFingerprint && installed?.stackFingerprint !== expectedFingerprint;
  const interval = authorization ? 5 * 60 * 1000 : 24 * 60 * 60 * 1000;
  if (active && !changed && !sync?.inProgress && !sync?.pendingPacks.length && !sync?.error && last && Date.now() - Date.parse(last) < interval) return;
  await installDictionary(apiBase, authorization);
  if (current() && !(await meta<DictionarySyncState>(db, "syncState"))?.pendingPacks.length) {
    await setMeta(db, "lastUpdateCheck", new Date().toISOString());
  }
}

export function installDictionary(apiBase: string, authorization?: string): Promise<PackManifest> {
  if (installPromise) {
    if (installAuthorization === authorization) return installPromise;
    installController?.abort();
    return installPromise.catch(() => undefined).then(() => installDictionary(apiBase, authorization));
  }
  installProgress = 0;
  installStage = "Preparing dictionary installation";
  installError = null;
  installApiBase = apiBase.replace(/\/$/, "");
  installAuthorization = authorization;
  installController = new AbortController();
  startInstallKeepAlive();
  void writeInstallSnapshot(true);
  const activationEpoch = privateActivationEpoch;
  installPromise = performInstall(apiBase, installController.signal, authorization, activationEpoch)
    .catch(async (error: unknown) => {
      installError = error instanceof DOMException && error.name === "AbortError" ? null : describeInstallError(error, installStage);
      if (installError && typeof location !== "undefined" && /^(moz|chrome)-extension:$/.test(location.protocol)) {
        console.error("[Shirabe] Dictionary installation failed", { stage: installStage, error });
      }
      const db = await openPublicDatabase();
      const sync = await meta<DictionarySyncState>(db, "syncState");
      const failures = (sync?.failures ?? 0) + 1;
      await setMeta(db, "syncState", { ...sync, scope: authorization ? "account" : "public", inProgress: false, targets: sync?.targets ?? [], pendingPacks: sync?.pendingPacks ?? [],
        lastSyncedAt: sync?.lastSyncedAt ?? null, failures, error: installError,
        retryAt: installError ? new Date(Math.max(Date.now() + Math.min(15, 2 ** Math.min(failures - 1, 4)) * 60_000,
          error instanceof DictionarySyncError && error.retryAt ? Date.parse(error.retryAt) : 0)).toISOString() : null });
      throw error;
    })
    .finally(async () => {
      const failed = installError != null;
      if (failed) await writeInstallSnapshot(false);
      else await clearInstallSnapshot();
      installPromise = null;
      installController = null;
      installApiBase = null;
      installAuthorization = undefined;
      stopInstallKeepAlive();
    });
  return installPromise;
}

export function cancelDictionaryInstall(): void {
  installController?.abort();
  // Snapshot stays "installing" until the abort settles in finally; clear early so
  // a reopened popup does not flash a zombie progress bar after Cancel.
  installStage = null;
  installProgress = 0;
  void clearInstallSnapshot();
}

function startInstallKeepAlive(): void {
  if (keepAliveTimer != null) return;
  // MV3 workers go idle ~30s after the last extension event. Dictionary import
  // is mostly IndexedDB and can outlive a closed popup; ping the runtime so the
  // worker (and in-memory installPromise / progress) stay alive.
  keepAliveTimer = setInterval(() => {
    const runtime = extensionRuntime();
    void runtime?.getPlatformInfo?.()?.then?.(() => undefined, () => undefined);
    void writeInstallSnapshot(true);
  }, 20_000);
}

function stopInstallKeepAlive(): void {
  if (keepAliveTimer == null) return;
  clearInterval(keepAliveTimer);
  keepAliveTimer = null;
}

function reportInstallProgress(progress: number, stage?: string | null): void {
  installProgress = progress;
  if (stage !== undefined) installStage = stage;
  const now = Date.now();
  // Throttle storage writes; the popup polls ~3×/s and does not need every tick.
  if (now - lastSnapshotWrite < 400) return;
  lastSnapshotWrite = now;
  void writeInstallSnapshot(true);
}

async function writeInstallSnapshot(installing: boolean): Promise<void> {
  const storage = extensionStorage();
  if (!storage) return;
  const snapshot: InstallStateSnapshot = {
    installing,
    progress: installProgress,
    stage: installStage,
    error: installError,
    apiBase: installApiBase,
    updatedAt: Date.now(),
  };
  try {
    await storage.set({ [INSTALL_STATE_KEY]: snapshot });
  } catch (error) {
    console.error("[Shirabe dictionary] could not persist install progress", error);
  }
}

async function clearInstallSnapshot(): Promise<void> {
  const storage = extensionStorage();
  if (!storage) return;
  try {
    await storage.remove(INSTALL_STATE_KEY);
  } catch {
    // Best-effort; a stale snapshot is cleared on the next successful install.
  }
}

async function readInstallSnapshot(): Promise<InstallStateSnapshot | null> {
  const storage = extensionStorage();
  if (!storage) return null;
  try {
    const stored = await storage.get(INSTALL_STATE_KEY);
    const value = stored[INSTALL_STATE_KEY];
    if (!value || typeof value !== "object") return null;
    const snapshot = value as InstallStateSnapshot;
    if (typeof snapshot.installing !== "boolean") return null;
    // Drop abandoned snapshots (worker died days ago without cleanup).
    if (snapshot.updatedAt && Date.now() - snapshot.updatedAt > 6 * 60 * 60 * 1000) {
      void clearInstallSnapshot();
      return null;
    }
    return snapshot;
  } catch {
    return null;
  }
}

function extensionStorage(): { get: (key: string) => Promise<Record<string, unknown>>; set: (items: Record<string, unknown>) => Promise<void>; remove: (key: string) => Promise<void> } | null {
  const api = (typeof globalThis !== "undefined" && ((globalThis as { browser?: { storage?: { session?: unknown; local?: unknown } }; chrome?: { storage?: { session?: unknown; local?: unknown } } }).browser
    || (globalThis as { chrome?: { storage?: { session?: unknown; local?: unknown } } }).chrome)) || null;
  const storage = api?.storage as { session?: { get: (key: string) => Promise<Record<string, unknown>>; set: (items: Record<string, unknown>) => Promise<void>; remove: (key: string) => Promise<void> }; local?: { get: (key: string) => Promise<Record<string, unknown>>; set: (items: Record<string, unknown>) => Promise<void>; remove: (key: string) => Promise<void> } } | undefined;
  // Prefer session (cleared when the browser restarts) but fall back to local.
  return storage?.session ?? storage?.local ?? null;
}

function extensionRuntime(): { getPlatformInfo?: () => Promise<unknown> } | null {
  const api = (typeof globalThis !== "undefined" && ((globalThis as { browser?: { runtime?: { getPlatformInfo?: () => Promise<unknown> } }; chrome?: { runtime?: { getPlatformInfo?: () => Promise<unknown> } } }).browser
    || (globalThis as { chrome?: { runtime?: { getPlatformInfo?: () => Promise<unknown> } } }).chrome)) || null;
  return api?.runtime ?? null;
}

export async function removeDictionary(): Promise<void> {
  if (installPromise) throw new Error("Wait for the current dictionary installation to finish.");
  await Promise.all([deleteDictionaryDatabase("public"), deleteDictionaryDatabase("private")]);
  installProgress = 0;
  installStage = null;
  installError = null;
  publicGenerationCache = null;
  privatePacksCache = null;
  audioRecipeCache = undefined;
  activeStackCache = null;
  lookupProbeCache.clear();
  void clearInstallSnapshot();
}

export async function deactivatePrivateDictionaries(): Promise<void> {
  disablePrivateDictionaryLookups();
  if (installPromise && installAuthorization) {
    installController?.abort();
    await installPromise.catch(() => undefined);
  }
  await deleteDictionaryDatabase("private");
  const db = await openPublicDatabase();
  if ((await meta<DictionarySyncState>(db, "syncState"))?.scope === "account") {
    await deleteMeta(db, "syncState");
    await clearInstallSnapshot();
    installError = null;
    installStage = null;
  }
  const manifest = await meta<PackManifest>(db, "manifest");
  activeStackCache = await meta<ActiveStack>(db, "localStack") ?? (manifest ? publicStack(manifest) : null);
  lookupProbeCache.clear();
}

export async function setActiveDictionaryStack(dictionaries: string[], dictionaryReveal: Record<string, "show" | "hover">,
  dictionaryNames: Record<string, string>, stackFingerprint: string): Promise<void> {
  const db = await openPublicDatabase();
  if (!await meta<PackManifest>(db, "manifest")) return;
  const next: ActiveStack = { stackFingerprint, dictionaries, dictionaryReveal, dictionaryNames, selected: true };
  if (JSON.stringify(activeStackCache) === JSON.stringify(next)) return;
  await setMeta(db, "localStack", next);
  activeStackCache = next;
}

export async function clearLocalDictionaryStack(): Promise<void> {
  const db = await openPublicDatabase();
  await deleteMeta(db, "localStack");
  activeStackCache = await storedActiveStack() ?? null;
  lookupProbeCache.clear();
}

export async function lookupOffline(query: string, languages: readonly GlossLanguage[], apiBase: string, voice?: string): Promise<Definition | null> {
  const normalized = normalize(query);
  const latin = /\p{Script=Latin}/u.test(normalized) && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(normalized);
  const source = latin ? normalized : normalized.slice(0, MAX_SCAN_CHARS);
  if (!source) return null;
  const db = await openPublicDatabase();
  const generation = await activePublicGeneration(db);
  if (!generation) throw new DictionaryNotInstalledError("look up words");
  let found = await lookupInDatabase(db, generation, source, languages, apiBase, latin);
  if (!found && latin) {
    const readings = await Promise.all(searchReadings(normalized).map((reading) =>
      lookupInDatabase(db, generation, reading, languages, apiBase, true)));
    found = readings.filter((definition): definition is PendingDefinition => definition !== null)
      .sort((a, b) => Number(Boolean(a.inflection?.length)) - Number(Boolean(b.inflection?.length))
        || Number(b.common) - Number(a.common)
        || (a.frequency ?? Infinity) - (b.frequency ?? Infinity)
        || (a.inflection?.length ?? 0) - (b.inflection?.length ?? 0))[0] ?? null;
  }
  if (!found && latin) throw new OfflineLookupUnavailableError("meaning");
  return forPopup(db, generation, found, languages, voice);
}

// One named entry, for a reader who PICKED it. Everything else in this file
// answers "which word is this"; this answers "show me that one", because the
// reader has already settled the question and re-deriving it would hand them
// back the word they just rejected.
//
// A direct primary-key read: the terms store is keyed on `generation\0id` and an
// entry handle IS that id ("jmdict:1247250"), so choosing costs one get rather
// than a fresh lookup. `surface` is the span they tapped, kept because sense
// restrictions are keyed on the spelling in front of them.
export async function lookupEntryOffline(
  entry: string, surface: string, languages: readonly GlossLanguage[], apiBase: string, voice?: string,
): Promise<Definition | null> {
  const db = await openPublicDatabase();
  const generation = await activePublicGeneration(db);
  if (!generation) throw new DictionaryNotInstalledError("look up words");
  const term = await getTermByPk(db, generation, entry);
  if (!term || !dictionaryEnabled(term.dictionary)) throw new OfflineLookupUnavailableError("entry");
  const hit = entryHit(term, surface);
  return forPopup(db, generation, stackedTermDefinition(hit, [hit], languages, apiBase), languages, voice);
}

// The most other words a marked word's card offers beside the one it opens.
const MAX_WORD_ALTERNATIVES = 7;

// A word Shirabe's tokenizer marked on the page, opened from the installed
// dictionary. The cut and the dictionary form are the server's; this only finds
// the entry they name. An inflected or merged word is looked up by its lemma
// alone, because its surface can spell an unrelated word (した is 下 as well as
// a form of する). A word that is its own lemma is looked up as written, the
// entry read the way this occurrence reads first, so 方 read ほう opens ほう.
// A word the pack spells neither way is reduced from its surface instead.
// When Shirabe named the entry (`entry`, the pack handle of the parse token's
// dictionary and sourceId) and the pack holds it, that entry leads, so the card
// opens what the website opens; the lemma's other words follow it.
export async function lookupWordOffline(
  word: { surface: string; lemma: string; reading?: string | null; entry?: string },
  languages: readonly GlossLanguage[], apiBase: string, voice?: string,
): Promise<{ definition: Definition | null; alternatives: Definition[] }> {
  const db = await openPublicDatabase();
  const generation = await activePublicGeneration(db);
  if (!generation) throw new DictionaryNotInstalledError("look up words");
  const surface = normalize(word.surface);
  const lemma = normalize(word.lemma) || surface;
  const probes = lookupVariants(lemma).map((variant) => ({
    prefix: surface, candidate: { text: variant.text, reasons: [], processingCost: variant.processingCost, emphasisRepair: variant.emphasisRepair },
  }));
  const occurrence = word.reading && lemma === surface ? katakanaToHiragana(normalize(word.reading)) : null;
  const readsAsWritten = (hit: LookupHit): number =>
    Number(!!occurrence && hit.term.readings.some((reading) => katakanaToHiragana(normalize(reading.text)) === occurrence));
  const named = word.entry ? await getTermByPk(db, generation, word.entry) : undefined;
  const chosen = named && dictionaryEnabled(named.dictionary) ? [entryHit(named, word.surface)] : [];
  const hits = [...chosen, ...(await hitsForCandidates(db, generation, probes, false))
    .sort((a, b) => readsAsWritten(b) - readsAsWritten(a) || dictionaryRung(a, b) || score(b, surface) - score(a, surface)
      || filedRung(a, b) || ownKanjiRank(a.term) - ownKanjiRank(b.term))]
    .filter((hit, index, all) => all.findIndex((other) => other.term.id === hit.term.id) === index);
  if (!hits.length) {
    const reduced = await lookupInDatabase(db, generation, surface, languages, apiBase, true);
    const definition = await forPopup(db, generation, reduced, languages, voice);
    return { definition, alternatives: definition ? [definition] : [] };
  }
  const leader = stackedTermDefinition(hits[0]!, hits, languages, apiBase);
  const shown = new Set(leader.senses.map((sense) => sense.sourceEntry));
  const others = hits.filter((hit) => !shown.has(hit.term.id)).slice(0, MAX_WORD_ALTERNATIVES);
  const [definition, ...alternatives] = await Promise.all([leader, ...others.map((hit) => termDefinition(hit, languages, apiBase))]
    .map((pending) => forPopup(db, generation, pending, languages, voice)));
  return { definition: definition ?? null, alternatives: [definition, ...alternatives].filter((item): item is Definition => !!item) };
}

function entryHit(term: Stored<OfflineTerm>, surface: string): LookupHit {
  const matched = normalize(surface) || term.headword;
  const spellings = new Set([...term.expressions, ...term.readings].map((item) => normalize(item.text)));
  const variants = [matched, ...searchReadings(matched)].flatMap(lookupVariants);
  const candidates = variants.flatMap((variant): Candidate[] => [
    { text: variant.text, reasons: [], processingCost: variant.processingCost },
    ...deinflect(variant.text).map((found) => ({
      text: found.term, reasons: found.inflections.map(inflectionLabel),
      processingCost: variant.processingCost, deinflection: found,
    })),
  ]).filter((candidate) => spellings.has(normalize(candidate.text)) && posSatisfiesInflection(term, candidate));
  candidates.sort((a, b) => (a.processingCost ?? 0) - (b.processingCost ?? 0) || a.reasons.length - b.reasons.length);
  return {
    term,
    candidate: candidates[0] ?? { text: matched, reasons: [] },
    prefixLength: [...matched].length,
    surface: matched,
  };
}

const KATAKANA = /[ァ-ヶ]/;
const HAS_KANJI = /[\p{Script=Han}]/u;
const HONORIFIC_PREFIX = /^[おご御]/;
const EMPHATIC = new Set([0x3063, 0x30c3, 0x30fc]); // っ ッ ー: the elongation marks
const HAS_EMPHATIC = /[っッー]/;

const katakanaToHiragana = (text: string): string =>
  text.replace(/[ァ-ヶ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60));

// Width is a typography accident of the page, never a distinction a reader
// means, but the two sides of a lookup fold it opposite ways: `normalize` puts
// the page's text through NFKC, which narrows ３ to 3, while JMdict files the
// counted number WIDE (３つ under 三つ, ＡＩ, ＥＤＴＡ). So a page writing 3つ
// probed 3つ, the pack held ３つ, and they never met: the run was cut into
// 3 | つの and a reader hovering it got nothing at all. The website was blind
// the same way and fixed it in `Entry.width_variants`.
const NARROW_ALNUM = /[0-9A-Za-z]/;
const widenAlnum = (text: string): string =>
  text.replace(/[0-9A-Za-z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0xfee0));

// Port of Yomitan's collapseEmphaticSequences (full collapse): interior elongation
// marks (っ/ッ/ー) are dropped, so すっっごーーい → すごい and すっごい → すごい.
// Leading/trailing elongation is left alone. Legit sokuon (学校 → がこう) also
// collapses to a spurious variant, but ranking prefers the verbatim match.
function collapseEmphatic(text: string): string {
  if (!HAS_EMPHATIC.test(text)) return text; // fast path: no marks, no allocation
  const chars = [...text];
  let left = 0;
  while (left < chars.length && EMPHATIC.has(chars[left].codePointAt(0) as number)) left += 1;
  let right = chars.length - 1;
  while (right >= 0 && EMPHATIC.has(chars[right].codePointAt(0) as number)) right -= 1;
  if (left > right) return text; // all elongation
  const middle = chars.slice(left, right + 1).filter((ch) => !EMPHATIC.has(ch.codePointAt(0) as number));
  return chars.slice(0, left).join("") + middle.join("") + chars.slice(right + 1).join("");
}

function firstPartOfSpeech(definition: Definition): string {
  for (const sense of definition.senses) {
    const code = sense.posCodes?.[0];
    if (code) return code;
  }
  return "";
}

// JMdict lists the に/な form of a word as an entry of its own: ように, ような,
// そんなに, 確かに are all real headwords. But Sudachi reads them as the head plus
// the adverbial copula and lemmatises to the head. Measured against the web's own
// output over 1,500 sentences, it strips the に/な exactly when the head is a
// na-adjective or a pre-noun adjectival (確かに→確か, そんなに→そんな, 好きな→好き)
// and keeps it when the head is a plain noun (ために, なしに) or nothing at all
// (さらに, すでに). So: keep the boundary: the phrase is what the reader saw and
// what the popup explains. Lemmatise the same way the site does, or a card
// minted here can never meet the one the site makes from the same sentence.
const COPULA_STEM_POS = [ "adj-na", "adj-pn" ];
// よう is the one head Sudachi splits off that JMdict does not class as either:
// ように/ような are `exp`, よう itself a plain noun. It is also the commonest by
// some way, so it is worth the exception rather than a rule stretched to fit it.
const COPULA_HEADS = new Set([ "よう" ]);

async function copulaBaseHit(db: IDBDatabase, generation: string, definition: Definition): Promise<LookupHit | undefined> {
  const headword = definition.headword;
  const pos = firstPartOfSpeech(definition);
  const lexicalPast = pos === "exp" && headword.endsWith("た");
  const lexicalNegative = /^じゃ/u.test(headword) && /^(?:aux|exp)/u.test(pos);
  if (lexicalPast || lexicalNegative || pos === "aux") {
    const candidates = deinflect(headword, { contextual: true })
      .filter((found) => lexicalPast || lexicalNegative || found.inflections.includes("-なら"))
      .filter((found) => found.term !== headword && matchesPos(found, ["cop"]))
      .map((found) => ({ prefix: headword, candidate: {
        text: found.term, reasons: found.inflections.map(inflectionLabel), deinflection: found,
      } }));
    const hits = await hitsForCandidates(db, generation, candidates, false);
    const copula = hits.filter((hit) => hit.term.senses.some((sense) => sense.partsOfSpeech.includes("cop"))).sort(byLadder)[0];
    return copula;
  }
}

async function adjectiveHead(db: IDBDatabase, generation: string, definition: PendingDefinition): Promise<string | null> {
  const headword = definition.headword;
  if (headword.length < 3 || !/[にな]$/.test(headword)) return null;
  const stem = headword.slice(0, -1);
  if (COPULA_HEADS.has(stem)) return stem;
  const hits = await hitsForCandidates(db, generation, [ { prefix: stem, candidate: { text: stem, reasons: [] } } ], false);
  const head = hits.find((hit) => hit.term.senses.some((sense) =>
    COPULA_STEM_POS.some((pos) => sense.partsOfSpeech.includes(pos))));
  if (!head) return null;
  if (isCommonWord(head) && !definition.common) return stem;
  const headRank = frequencyForHit(head);
  return headRank !== null && headRank < (definition.rankFrequency ?? UNRANKED) ? stem : null;
}

async function lexicalAdverbBase(db: IDBDatabase, generation: string, definition: Definition): Promise<LookupHit | undefined> {
  const surface = normalize(definition.sourceForm ?? definition.headword);
  if (firstPartOfSpeech(definition) !== "adv" || !surface.endsWith("く") || !definition.reading) return;
  const forms = deinflect(surface).filter((form) => form.inflections.length === 1 && form.inflections[0] === "-く");
  const phonetic = deinflect(definition.reading).filter((form) => form.inflections.length === 1 && form.inflections[0] === "-く");
  const hits = await hitsForCandidates(db, generation, forms.map((form) => ({
    prefix: surface, candidate: { text: form.term, reasons: form.inflections.map(inflectionLabel), deinflection: form },
  })), false);
  const adjectives = hits.filter((hit) => firstSensePos(hit) === "adj-i" && isUsedWord(hit)
    && phonetic.some((form) => form.term === readingFor(hit.term, hit.candidate.text)
      && matchesPos(form, ["adj-i"])));
  const bases = new Set(adjectives.map((hit) => hit.candidate.text));
  return bases.size === 1 ? adjectives.sort(byLadder)[0] : undefined;
}

async function referencedImperativeBase(db: IDBDatabase, generation: string, definition: Definition): Promise<LookupHit | undefined> {
  if (firstPartOfSpeech(definition) !== "exp" || !definition.reading) return;
  const references = definition.senses[0]?.xrefs?.filter((xref) => xref.kind === "related") ?? [];
  if (!references.length) return;
  const surface = normalize(definition.sourceForm ?? definition.headword);
  const forms = deinflect(surface).filter((form) => form.inflections.length === 1 && form.inflections[0] === "imperative");
  const phonetic = deinflect(definition.reading).filter((form) => form.inflections.length === 1 && form.inflections[0] === "imperative");
  const hits = await hitsForCandidates(db, generation, forms.map((form) => ({
    prefix: surface, candidate: { text: form.term, reasons: form.inflections.map(inflectionLabel), deinflection: form },
  })), false);
  const verbs = hits.filter((hit) => firstSensePos(hit).startsWith("v")
    && references.some((xref) => hit.term.expressions.some((expression) => expression.text === xref.text)
      && (!xref.reading || xref.reading === readingFor(hit.term, hit.candidate.text)))
    && phonetic.some((form) => form.term === readingFor(hit.term, hit.candidate.text)
      && matchesPos(form, hit.term.senses.flatMap((sense) => sense.partsOfSpeech))));
  return new Set(verbs.map((hit) => hit.candidate.text)).size === 1 ? verbs.sort(byLadder)[0] : undefined;
}

// The spellings to probe for one on-page surface: the verbatim text plus its
// script-folded / elongation-collapsed forms, each tagged with how many text
// transforms it took (0 = verbatim). Emphasis katakana (スゴイ→すごい) and stretched
// kana (すっごーい→すごい) are pervasive in captions/subtitles yet stored in JMdict as
// plain hiragana readings, so without folding they miss and become unknown runs.
// The processingCost lets ranking keep a coincidental folded homophone from
// beating the literal word. We fold katakana→hiragana (readings are hiragana in
// the pack, so this needs no reindex) but not the rare inverse, to bound probes.
export function lookupVariants(prefix: string): Array<{ text: string; processingCost: number; emphasisRepair?: boolean }> {
  prefix = prefix.normalize("NFKC");
  const variants: ReturnType<typeof lookupVariants> = [{ text: prefix, processingCost: 0 }];
  // Linear scan rather than a Set: this runs for every probed prefix of every
  // position, and there are at most four variants, so the allocation costs more
  // than the lookup saves.
  const add = (text: string, cost: number, emphasisRepair = false): void => {
    if (!text || variants.some((variant) => variant.text === text)) return;
    variants.push({ text, processingCost: cost, ...(emphasisRepair ? { emphasisRepair: true } : {}) });
  };
  // Old/variant kanji (旧字体・異体字) standardize to the modern form: 萬→万, 國→国,
  // which NFKC does not do (they are distinct unified ideographs). Safe at any
  // length: it only rewrites kanji, so it can't invent a kana word.
  if (HAS_KANJI.test(prefix)) add(convertVariants(prefix), 1);
  // Safe at any length, and before the length guard below for that reason: a
  // lone 3 is a number whichever width it is written in, so widening cannot
  // invent a different word the way folding kana could.
  if (NARROW_ALNUM.test(prefix)) add(widenAlnum(prefix), 1);
  // A single mora is never an emphasis (スゴイ) or stretched (すっごい) form, but a
  // lone katakana ミ would fold to み and deinflect to 見る: so only vary length ≥ 2.
  const chars = [...prefix];
  if (chars.length < 2) return variants;
  // Honorific お/ご is productive, but JMdict only lists some of what it forms:
  // ご連絡 is an entry, ご配慮 is not. Without the stripped variant the reader gets
  // the bare prefix as its own lookup and the noun as another, so the same
  // construction reads two different ways depending on dictionary coverage.
  // Only before a kanji stem: お/ご before kana far more often opens an ordinary
  // word (おもう, およそ, ごはん) than an honorific. Listed forms are unaffected
  // either way: they match verbatim at cost 0 and outrank this by `processing`.
  if (HONORIFIC_PREFIX.test(prefix) && HAS_KANJI.test(chars[1])) add(chars.slice(1).join(""), 1);
  if (KATAKANA.test(prefix)) add(katakanaToHiragana(prefix), 1);
  const collapsed = collapseEmphatic(prefix);
  if (collapsed !== prefix) {
    add(collapsed, 1, true);
    if (KATAKANA.test(collapsed)) add(katakanaToHiragana(collapsed), 2, true);
  }
  return variants;
}

function byLadder(a: LookupHit, b: LookupHit): number {
  const dictionary = dictionaryRung(a, b);
  if (dictionary) return dictionary;
  const filed = filedRung(a, b);
  if (filed) return filed;
  // Rung 3: the reading the sentence used.
  const reading = Number(Boolean(matchingExpression(b))) - Number(Boolean(matchingExpression(a)));
  if (reading) return reading;
  // Rung 4: common, then rank, then a stable id so the order never wobbles.
  const common = Number(isCommonWord(b)) - Number(isCommonWord(a));
  if (common) return common;
  const rank = wordFrequency(a) - wordFrequency(b);
  if (rank) return rank;
  return a.term.id.localeCompare(b.term.id);
}

// Rung 2, and the one rung both the CUT and the LIST run: a word the spelling
// NAMES beats one it merely reads as. `filed` on the server; here, the entry
// leading with this spelling, or a usually-kana word matching by reading, which
// is what `Entry#headword?` means.
//
// …but a spelling's own words do not get to be rare AND win, which is the second
// half of `WordIds#pick`'s version. とき is filed under 鴇, the crested ibis
// whose kana form JMdict lists, and merely CARRIES 時: a reader writing とき
// means the time. Stated pairwise so one comparator can hold it: a carried
// COMMON word beats a filed rare one, and filed wins every other way round. は
// keeps its particle, which is filed AND common, so this never reaches it.
function filedRung(a: LookupHit, b: LookupHit): number {
  if (!/\p{Script=Han}/u.test(a.surface) && a.surface === b.surface
    && VERBAL_POS.test(firstSensePos(a)) && VERBAL_POS.test(firstSensePos(b))) return 0;
  const aFiled = isFiledUnder(a, a.surface);
  if (aFiled === isFiledUnder(b, b.surface)) return 0;

  const [ filed, carried ] = aFiled ? [ a, b ] : [ b, a ];
  const filedFirst = !isCommonWord(filed) && isCommonWord(carried) ? 1 : -1;
  return aFiled ? filedFirst : -filedFirst;
}

// `Entry#common?`, ported: rung 4 asks whether the WORD is common, not whether
// this writing of it is. A word its spelling merely CARRIES has no matching
// expression at all (君 is not written きみ), so asking the writing answers false
// for every carried word and hands the rung straight to corpus rank, which is
// keyed on SPELLING and reports one number for は, 歯, 葉, 刃 and 派 alike. It is
// also the flag `alternativesFor` reports on each candidate, so the order and the
// label now come from the same question.
//
// The writing still wins where there is one: a rare spelling of a common word is
// a deliberate choice by whoever wrote the page, and rung 4 keeps saying so.
function isCommonWord(hit: LookupHit): boolean {
  return matchingExpression(hit)?.common ?? hit.term.expressions.some((expression) => expression.common);
}

// `Entry#headword?`, ported: a kanji writing the term is filed under, or a kana
// one where the word is usually written in kana. 君 merely READS きみ, so it is
// carried rather than filed, which is exactly the distinction that decides
// whether a spelling's own word or a borrowed one leads.
function isFiledUnder(hit: LookupHit, surface: string): boolean {
  const text = normalize(surface);
  const expression = hit.term.expressions.find((item) => normalize(item.text) === text);
  if (!expression) return false;
  return expression.script !== "kana" || isUsuallyKana(hit.term);
}

// A token's price: how rare it is, logged so the difference between rank 2 and
// rank 400 does not swamp everything else. An unranked entry is not free: it is
// the expensive case, because "a word nobody uses" is exactly what a greedy match
// hallucinates out of two neighbouring words.
const UNRANKED = 300_000;
async function lookupInDatabase(db: IDBDatabase, generation: string, source: string, languages: readonly GlossLanguage[], apiBase: string, whole = false): Promise<PendingDefinition | null> {
  const prefixes = whole ? [source] : prefixesLongestFirst(source);
  // Exact prefixes first: IndexedDB reads run concurrently, and this is the
  // overwhelmingly common case. Each prefix is probed in its verbatim spelling
  // and its folded/collapsed variants so emphasis katakana and stretched kana
  // still reach their dictionary entry.
  const exactHits = await hitsForCandidates(db, generation, prefixes.flatMap((prefix) =>
    lookupVariants(prefix).map((variant) => ({
      prefix, candidate: { text: variant.text, reasons: [], processingCost: variant.processingCost, emphasisRepair: variant.emphasisRepair },
    }))));

  // Deinflecting only when nothing matched exactly loses to any shorter entry
  // that happens to be a real word: 読みませんでした matched the noun 読み and never
  // reached 読む; 高くなかった matched 高 instead of 高い. Only a prefix longer than
  // the exact match can improve on it, so deinflect just those: keeping
  // longest-match semantics without paying for deinflection on every lookup.
  // Only a VERBATIM exact match may suppress deinflecting its own span. A folded
  // one is a guess about the spelling (あった → collapse the sokuon → あた, an
  // obscure old unit of length), and letting the guess stand in for the span
  // meant あった never reached ある at all.
  const usableExact = exactHits.filter((hit) => !hit.candidate.processingCost);
  const longestExact = usableExact.reduce((length, hit) => Math.max(length, hit.prefixLength), 0);
  const longerPrefixes = prefixes.filter((prefix) => [...prefix].length > longestExact);
  const deinflectedHits = longerPrefixes.length
    ? await hitsForCandidates(db, generation, longerPrefixes.flatMap((prefix) =>
      lookupVariants(prefix).flatMap((variant) =>
        deinflect(variant.text).map((found) => ({
          prefix,
          candidate: { text: found.term, reasons: found.inflections.map(inflectionLabel), processingCost: variant.processingCost, emphasisRepair: variant.emphasisRepair, deinflection: found },
        })))))
    : [];

  // Rank both sets together rather than letting a deinflection displace an exact
  // match outright: 全く is an adverb the page literally spells that way, not
  // the ku-form of the rare adjective 全い. The longest span still leads, so
  // 読みませんでした reaches 読む and not the noun 読み.
  const hits = [...deinflectedHits, ...exactHits];
  hits.sort((a, b) => b.prefixLength - a.prefixLength
    || dictionaryRung(a, b)
    || score(b, source) - score(a, source)
    || filedRung(a, b)
    || ownKanjiRank(a.term) - ownKanjiRank(b.term));
  return hits[0] ? stackedTermDefinition(hits[0], hits, languages, apiBase) : null;
}

function ownKanjiRank(term: OfflineTerm): number {
  const reading = term.readings.find((item) => item.kind === "kana")?.text;
  const writings = new Set(term.expressions.filter((item) => /\p{Script=Han}/u.test(item.text)
    && !item.tags.some((tag) => SEARCH_ONLY_TAGS.has(tag))).map((item) => item.text));
  return Math.min(...(term.frequencies ?? []).filter((row) => writings.has(row.text) && row.reading === reading).map((row) => row.rank));
}

function dictionaryRung(a: LookupHit, b: LookupHit): number {
  return dictionaryRank(a.term.dictionary) - dictionaryRank(b.term.dictionary);
}

function dictionaryRank(slug: string): number {
  const found = (activeStackCache?.dictionaries ?? []).findIndex((source) => source.split(":", 1)[0] === slug);
  return found < 0 ? Number.MAX_SAFE_INTEGER : found;
}

// Kanji are a separate corpus, never a word-search result: the server draws the
// same line by whitelisting `kind: definition/name/encyclopedia` out of search
// (searches_controller.rb) and reaching KANJIDIC only from an explicit kanji
// page or an in-card breakdown. This is that explicit path: the popup's kanji
// strip, which is our breakdown.
export async function lookupKanjiOffline(character: string, languages: readonly GlossLanguage[], apiBase: string): Promise<Definition | null> {
  const source = normalize(character);
  if ([...source].length !== 1 || !isKanji(source)) return null;
  const db = await openPublicDatabase();
  const generation = await activePublicGeneration(db);
  if (!generation) throw new DictionaryNotInstalledError("look up words");
  const kanji = await getByPk<Stored<OfflineKanji>>(db, "kanji", `${generation}\0${source}`);
  return kanji ? kanjiDefinition(kanji, languages, apiBase) : null;
}

async function hitsForCandidates(
  db: IDBDatabase,
  generation: string,
  probes: Array<{ prefix: string; candidate: Candidate }>,
  longestOnly = true,
): Promise<LookupHit[]> {
  if (!probes.length) return [];
  // IndexedDB commits a transaction once its requests drain, so issuing every
  // probe in this tick keeps them on ONE transaction instead of opening one per
  // candidate. The multiEntry index answers with the term records themselves, so
  // a probe is one query rather than a key lookup followed by a fetch per id.
  // Normalize the probe only: `prefix` stays the on-page surface, which is what
  // the page highlights.
  const resolved = await Promise.all(probes.map(async (probe) => ({
    ...probe,
    terms: (await termsForProbe(db, generation, normalize(probe.candidate.text)))
      .filter((term) => dictionaryEnabled(term.dictionary) && posSatisfiesInflection(term, probe.candidate)),
  })));
  const longest = resolved.find((probe) => probe.terms.length)?.prefix;
  if (!longest) return [];
  const seen = new Set<string>();
  return resolved
    .filter((probe) => (!longestOnly || probe.prefix === longest) && probe.terms.length)
    .flatMap((probe) => probe.terms.flatMap((term) => {
      // Keyed by the CANDIDATE too, not just the prefix: a text-processor variant
      // often resolves to the same term as the verbatim spelling (學校/学校,
      // すごーい/すごい). Deduping on prefix alone kept only the verbatim probe.
      // The processing cost in `score` still prefers the verbatim when both match.
      const key = longestOnly ? term.id : `${probe.prefix}\0${probe.candidate.text}\0${term.id}`;
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ term, candidate: probe.candidate, prefixLength: [...probe.prefix].length, surface: probe.prefix }];
    }));
}

function dictionaryEnabled(slug: string): boolean {
  return activeStackCache?.dictionaries.some((source) => source.split(":", 1)[0] === slug) ?? false;
}

const SEARCH_ONLY_TAGS = new Set(["sK", "sk"]);
// Kanji spellings that do not represent how the word is normally written, which
// is what makes a word "usually kana". `sK` belongs here as surely as `rK`: a
// search-only form is not merely rare, it is one JMdict refuses to display at
// all, so a word whose every kanji form is `sK` is written in kana and nothing
// else. Leaving it out said カレー was not filed under カレー (its only kanji
// forms, 咖哩 and 咖喱, are both `sK`), and a JMnedict "Curry" that IS written
// カレー then took the rung and the word.
const RARE_KANJI_TAGS = new Set(["rK", "oK", "sK"]);
const USED_WORD_RANK = 50_000;

// A deinflected candidate must land on a term whose part-of-speech can actually
// take that inflection: いつだった → いつだつ (godan った→つ, conditions v5) must not
// match 逸脱 (a noun/suru-verb). Exact candidates carry no conditions and always
// pass: only deinflections are gated, and like Yomitan an entry with no matching
// conjugating class simply doesn't match (a noun has no verb rules to fire).
function posSatisfiesInflection(term: Stored<OfflineTerm>, candidate: Candidate): boolean {
  if (!candidate.deinflection) return true;
  if (term.sourceHeadwords?.length) {
    const candidateText = normalize(candidate.text);
    return term.sourceHeadwords.some((headword) => {
      const sourceText = normalize(headword.text);
      const sourceReading = normalize(headword.reading);
      const candidateMatchesPair = candidateText === sourceText || candidateText === sourceReading;
      if (!candidateMatchesPair || !matchesPos(candidate.deinflection!, headword.rules)) return false;
      return term.readings.some((reading) => normalize(reading.text) === normalize(headword.reading) &&
        (!reading.appliesTo?.length || reading.appliesTo.some((text) => normalize(text) === normalize(headword.text))));
    });
  }
  const codes = term.senses.flatMap((sense) => sense.partsOfSpeech);
  if (matchesPos(candidate.deinflection, codes)) return true;
  if (codes.includes("exp") && /(?:だ|です)$/u.test(candidate.text) && matchesPos(candidate.deinflection, ["cop"])) return true;
  if (!codes.length || !codes.every((code) => code === "exp" || code === "unc")) return false;
  const expression = term.expressions.find((item) => normalize(item.text) === normalize(candidate.text));
  return Boolean(expression?.inflectionClass && matchesPos(candidate.deinflection, [expression.inflectionClass]));
}

function matchingExpression(hit: LookupHit) {
  const normalized = normalize(hit.candidate.text);
  return hit.term.expressions.find((expression) => normalize(expression.text) === normalized);
}

// The kana that spells the form the surface matched: mirrors WordCard#reading_for.
// A kana form reads as itself; a written form takes the first reading JMdict says
// applies to it, so 良い天気 reads よいてんき while いい天気 reads いいてんき. Pairing a
// form with a reading it doesn't own leaves the two unalignable, and furigana
// smears over the whole word instead of sitting on the kanji.
function readingFor(term: Stored<OfflineTerm>, matched: string | undefined): string | null {
  const kana = term.readings.filter((item) => item.kind === "kana");
  const applicable = matched
    ? kana.find((item) => item.text === matched) ??
      kana.find((item) => !item.appliesTo || item.appliesTo.includes(matched))
    : undefined;
  return (applicable ?? kana[0] ?? term.readings[0])?.text ?? null;
}

// WordCard leads with a matched kanji form or the entry's dictionary heading.
// A clicked kana form remains on sourceForm without replacing that heading.
function displayHeadword(hit: LookupHit, reading: string | null): string {
  const matched = matchingExpression(hit);
  if (matched && (matched.text === hit.surface || hit.candidate.deinflection) &&
    (matched.script === "kanji" || matched.script === "mixed" && /\p{Script=Han}/u.test(matched.text))) return matched.text;
  if (reading && isUsuallyKana(hit.term) && /\p{Script=Han}/u.test(hit.term.headword)) return reading;
  return hit.term.headword;
}

// WordCard/Entry#usually_kana?: JMdict `uk`, or every kanji writing is rare
// (rK/oK), or the word is kana-only. Such a word's kana IS its normal spelling.
function isUsuallyKana(term: Stored<OfflineTerm>): boolean {
  // Primary sense only: the backend reads `senses.first` (Entry#usually_kana?),
  // not "any sense", so a `uk` annotation on a minor later sense must not flip the
  // whole entry to kana. The pack writes senses in sense order, so senses[0] is
  // that primary sense (the exporter drops only senses with no glosses at all).
  if (term.senses[0]?.misc.includes("uk")) return true;
  const kanjiForms = term.expressions.filter((expression) => expression.script !== "kana");
  if (!kanjiForms.length) return true;
  return kanjiForms.every((expression) => expression.tags.some((tag) => RARE_KANJI_TAGS.has(tag)));
}

// A word people actually write: JMdict calls this spelling common, or the
// corpus ranks it. A rare adjective is no explanation for a common adverb.
function isUsedWord(hit: LookupHit): boolean {
  const frequency = frequencyForHit(hit);
  return !!matchingExpression(hit)?.common || (frequency !== null && frequency <= USED_WORD_RANK);
}

// A word that conjugates: the deinflector can only have reached it as a form.
const VERBAL_POS = /^(v[0-9a-z-]+|adj-i)$/;
function firstSensePos(hit: LookupHit): string {
  for (const sense of hit.term.senses) {
    const code = sense.partsOfSpeech[0];
    if (code) return code;
  }
  return "";
}

function wordFrequency(hit: LookupHit, { distinguishSpellings = true } = {}): number {
  const reading = readingFor(hit.term, hit.candidate.text);
  const rows = (hit.term.frequencies ?? []).filter((row) => row.reading === reading || row.reading === null);
  const normalKanji = new Set(hit.term.expressions.filter((expression) => expression.script === "kanji"
    && !expression.tags.some((tag) => tag === "rK" || tag === "oK")).map((expression) => expression.text));
  const distinct = rows.filter((row) => normalKanji.has(row.text));
  return Math.min(...(distinguishSpellings && distinct.length ? distinct : rows).map((row) => row.rank));
}

// Corpus rank for this hit: the applicable [text, reading] pair first, with a
// text-only floor as fallback. Mirrors Entry.contextual_matches:
// `frequency[[text, reading]] || text_frequency[text]`.
//
// Both halves matter. Keying on text ALONE lets a spelling shared with a
// homograph inherit the other reading's rank (辛い is common as からい, far rarer as
// つらい), which floats a rare reading through the confidence gate and up the
// ranking. Keying on the pair alone misses words the corpus filed under a reading
// this entry does not use (いい天気 is ranked under よいてんき but reads いいてんき),
// so the floor keeps those from looking rankless.
function frequencyForHit(hit: LookupHit): number | null {
  const text = normalize(hit.candidate.text);
  const rows = (hit.term.frequencies ?? []).filter((item) => normalize(item.text) === text);
  if (!rows.length) return null;
  const readings = new Set(hit.term.readings.map((item) => normalize(item.text)));
  const applicable = rows.filter((item) => item.reading != null && readings.has(normalize(item.reading)));
  const pool = applicable.length ? applicable : rows;
  return Math.min(...pool.map((item) => item.rank));
}

function cardSidecarHeadword(term: Stored<OfflineTerm>): string | undefined {
  const spelled = term.expressions.filter((expression) => expression.script === "kanji" &&
    !expression.tags.some((tag) => SEARCH_ONLY_TAGS.has(tag)));
  const kana = term.expressions.find((expression) => expression.script === "kana" && expression.common)
    ?? term.expressions.find((expression) => expression.script === "kana");
  const kanji = spelled[0];
  if (!isUsuallyKana(term)) return kanji?.text ?? kana?.text;
  const kanaIsIdentity = !kanji || term.expressions.some((expression) => expression.common) ||
    spelled.every((expression) => expression.tags.some((tag) => tag === "rK" || tag === "oK"));
  return kanaIsIdentity ? kana?.text ?? kanji?.text : kanji.text;
}

function cardFrequency(term: Stored<OfflineTerm>, reading: string | null): number | null {
  const headword = cardSidecarHeadword(term);
  const rows = (term.frequencies ?? []).filter((item) => item.text === headword && item.reading === reading);
  return rows.length ? Math.min(...rows.map((item) => item.rank)) : null;
}

async function termsForProbe(db: IDBDatabase, generation: string, probe: string): Promise<Array<Stored<OfflineTerm>>> {
  const privateDb = await privateDatabaseIfPresent();
  const personal = privateDb ? (await installedPrivatePacks(privateDb)).filter((pack) => dictionaryEnabled(pack.manifest.dictionaries[0]!.slug)) : [];
  const key = `${generation}\0${personal.map((pack) => pack.generation).join(",")}\0${probe}`;
  const cached = lookupProbeCache.get(key);
  if (cached) return cached;
  const requests = [requestResult<Array<Stored<OfflineTerm>>>(
    db.transaction("terms").objectStore("terms").index("lookupKeys").getAll(IDBKeyRange.only(`${generation}\0${probe}`)),
  )];
  if (privateDb && personal.length) {
    const index = privateDb.transaction("terms").objectStore("terms").index("lookupKeys");
    requests.push(...personal.map((pack) => requestResult<Array<Stored<OfflineTerm>>>(index.getAll(IDBKeyRange.only(`${pack.generation}\0${probe}`)))));
  }
  const terms = (await Promise.all(requests)).flat();
  lookupProbeCache.set(key, terms);
  return terms;
}

async function performInstall(apiBase: string, signal: AbortSignal, authorization: string | undefined, activationEpoch: number): Promise<PackManifest> {
  const publicDb = await openPublicDatabase();
  const previousSync = await meta<DictionarySyncState>(publicDb, "syncState");
  await setMeta(publicDb, "syncState", { ...previousSync, scope: authorization ? "account" : "public", inProgress: true,
    targets: previousSync?.targets ?? [], pendingPacks: previousSync?.pendingPacks ?? [], retryAt: null, error: null,
    failures: previousSync?.failures ?? 0, lastSyncedAt: previousSync?.lastSyncedAt ?? null });
  reportInstallProgress(0, "Fetching the dictionary manifest");
  const client = createShirabeClient({ baseUrl: apiBase, accessToken: authorization?.replace(/^Bearer /, "") });
  const manifest = authorization
    ? await client.listDictionaryPacks({ cache: "no-store", signal })
    : await client.getCurrentDictionaryPack({ cache: "no-store", signal });
  if (signal.aborted) throw new DOMException("Dictionary installation cancelled.", "AbortError");
  if (!manifest.data) {
    const detail = manifest.error as { detail?: string; title?: string } | undefined;
    throw new DictionarySyncError(`Dictionary manifest: ${detail?.detail ?? detail?.title ?? `HTTP ${manifest.response?.status ?? 0}`}`, manifest.response);
  }
  const payload = manifest.data as PackManifest | DictionaryStackManifest;
  const stack = authorization ? validateStackManifest(payload as DictionaryStackManifest) : null;
  const packs = stack ? stack.packs : [payload as PackManifest];
  packs.forEach(validateManifest);
  if (stack) {
    if (activationEpoch !== privateActivationEpoch) throw new DOMException("Private dictionary activation was superseded.", "AbortError");
    await openPrivateDatabase();
    if (activationEpoch !== privateActivationEpoch) throw new DOMException("Private dictionary activation was superseded.", "AbortError");
    const installedStack = { ...activeStack(stack), dictionaryNames: activeStackCache?.dictionaryNames ?? {} };
    activeStackCache = installedStack;
  }
  reportInstallProgress(installProgress, "Checking offline dictionary storage");
  const publicPack = packs[0]!;
  await setMeta(publicDb, "syncState", { inProgress: true, scope: authorization ? "account" : "public", targets: packs, pendingPacks: stack?.pendingPacks ?? [],
    retryAt: null, lastSyncedAt: previousSync?.lastSyncedAt ?? null, failures: previousSync?.failures ?? 0, error: null });
  if (stack) {
    if (signal.aborted || activationEpoch !== privateActivationEpoch) throw new DOMException("Dictionary installation cancelled.", "AbortError");
    await reconcilePrivatePacks(await openPrivateDatabase(), stack.packs.filter((pack) => pack.kind === "overlay"), stack.pendingPacks);
  }
  await installPacks(publicDb, publicPack.contentRevision, [publicPack], signal);

  if (!stack) {
    await deleteDictionaryDatabase("private");
    activeStackCache = await meta<ActiveStack>(publicDb, "localStack") ?? publicStack(publicPack);
    await finishDictionarySync(publicDb, []);
    reportInstallProgress(1, null);
    return publicPack;
  }

  const privateDb = await openPrivateDatabase();
  const personalPacks = stack.packs.filter((pack) => pack.kind === "overlay");
  await installPrivatePacks(privateDb, personalPacks, signal, authorization, activationEpoch);
  if (signal.aborted || activationEpoch !== privateActivationEpoch) throw new DOMException("Dictionary installation cancelled.", "AbortError");
  const installedStack: InstalledStack = { ...activeStack(stack),
    privateRevision: privateGeneration((await installedPrivatePacks(privateDb)).map((pack) => pack.manifest)) };
  if (stack.pendingPacks.length) installedStack.stackFingerprint = "";
  await setMeta(privateDb, "stack", installedStack);
  await finishDictionarySync(publicDb, stack.pendingPacks, retryAfter(manifest.response?.headers.get("Retry-After")));
  reportInstallProgress(1, null);
  return combinedManifest(packs, packs.map((pack) => pack.contentRevision).join("."), "dictionary-stack.ndjson.gz");
}

async function finishDictionarySync(db: IDBDatabase, pendingPacks: string[], retryAt: string | null = null): Promise<void> {
  const previous = await meta<DictionarySyncState>(db, "syncState");
  await setMeta(db, "syncState", { ...previous, inProgress: false, pendingPacks, failures: 0, error: null,
    lastSyncedAt: pendingPacks.length ? previous?.lastSyncedAt ?? null : new Date().toISOString(),
    retryAt: pendingPacks.length ? retryAt ?? new Date(Date.now() + 60_000).toISOString() : null });
}

async function installedPrivatePacks(db: IDBDatabase): Promise<InstalledPrivatePack[]> {
  if (privatePacksCache) return privatePacksCache;
  const epoch = privateActivationEpoch;
  const packs = await meta<InstalledPrivatePack[]>(db, "packs") ?? [];
  if (epoch !== privateActivationEpoch) return [];
  privatePacksCache = packs.filter((pack) => {
    try { validateManifest(pack.manifest); return pack.manifest.dictionaries.length === 1; }
    catch { return false; }
  });
  return privatePacksCache;
}

async function savePrivatePacks(db: IDBDatabase, packs: InstalledPrivatePack[]): Promise<void> {
  const previous = await installedPrivatePacks(db);
  const changed = previous.length !== packs.length || previous.some((pack) => !packs.some((item) => item.generation === pack.generation));
  const stack = changed ? await meta<ActiveStack>(db, "stack") : undefined;
  const transaction = db.transaction("meta", "readwrite");
  transaction.objectStore("meta").put({ key: "packs", value: packs });
  if (stack) transaction.objectStore("meta").put({ key: "stack", value: { ...stack, stackFingerprint: "" } });
  await transactionDone(transaction);
  privatePacksCache = packs;
  if (changed) {
    lookupProbeCache.clear();
  }
}

async function reconcilePrivatePacks(db: IDBDatabase, packs: PackManifest[], pending: string[]): Promise<void> {
  const accessible = new Set([...packs.flatMap((pack) => pack.dictionaries.map(({ slug }) => slug)), ...pending]);
  const installed = (await installedPrivatePacks(db)).filter((pack) => accessible.has(pack.manifest.dictionaries[0]!.slug));
  await savePrivatePacks(db, installed);
  await cleanupOtherGenerations(db, new Set(installed.map((pack) => pack.generation)));
}

async function installPrivatePacks(db: IDBDatabase, packs: PackManifest[], signal: AbortSignal,
  authorization: string | undefined, activationEpoch: number): Promise<void> {
  let installed = await installedPrivatePacks(db);
  const ordered = [...packs].sort((a, b) => dictionaryRank(a.dictionaries[0]!.slug) - dictionaryRank(b.dictionaries[0]!.slug));
  for (const pack of ordered) {
    if (pack.dictionaries.length !== 1) throw new Error("A personal pack must contain one dictionary.");
    const slug = pack.dictionaries[0]!.slug;
    const generation = `${slug}@${pack.contentRevision}-${pack.sha256}`;
    if (installed.some((current) => current.generation === generation)) continue;
    if (signal.aborted || activationEpoch !== privateActivationEpoch) throw new DOMException("Dictionary installation cancelled.", "AbortError");
    reportInstallProgress(Math.max(installProgress, 0.1), `Updating ${slug}; unchanged dictionaries stay installed`);
    await clearGeneration(db, generation);
    try {
      await importPack(db, generation, pack, signal, authorization);
      if (signal.aborted || activationEpoch !== privateActivationEpoch) throw new DOMException("Dictionary installation cancelled.", "AbortError");
      installed = [...installed.filter((current) => current.manifest.dictionaries[0]!.slug !== slug), { generation, manifest: pack }];
      await savePrivatePacks(db, installed);
    } catch (error) {
      await clearGeneration(db, generation);
      throw error;
    }
    await cleanupOtherGenerations(db, new Set(installed.map((current) => current.generation)));
  }
}

async function installPacks(
  db: IDBDatabase, generation: string, packs: PackManifest[], signal: AbortSignal, authorization?: string,
): Promise<void> {
  if (await activeGeneration(db) === generation) return;
  await clearGeneration(db, generation);
  try {
    for (const [index, pack] of packs.entries()) {
      reportInstallProgress(Math.max(installProgress, 0.1), `Downloading dictionary ${index + 1} of ${packs.length}`);
      await importPack(db, generation, pack, signal, authorization);
    }
    const manifest = combinedManifest(packs, generation, packs.length === 1 ? packs[0]!.artifact : "dictionary-overlay.ndjson.gz");
    const previous = await meta<string>(db, "activeGeneration");
    reportInstallProgress(Math.max(installProgress, 0.96), "Preparing dictionary search");
    await cleanupOtherGenerations(db, new Set([generation, ...(previous ? [previous] : [])]));
    await activateGeneration(db, generation, manifest, previous);
    setGenerationCache(db, generation);
    if (db.name === PUBLIC_DB_NAME) audioRecipeCache = manifest.audio;
    lookupProbeCache.clear();
  } catch (error) {
    await clearGeneration(db, generation);
    throw error;
  }
}

async function importPack(
  db: IDBDatabase, generation: string, pack: PackManifest, signal: AbortSignal, authorization?: string,
): Promise<void> {
  const response = await fetch(pack.downloadUrl, {
    cache: "no-store", signal, ...(authorization ? { headers: { Authorization: authorization } } : {}),
  });
  if (!response.ok) throw new DictionarySyncError(await responseFailure("Dictionary download", response), response);
  if (!response.body) throw new Error("This browser cannot stream the dictionary download.");
  const [importBranch, hashBranch] = response.body.tee();
  const digestPromise = sha256Stream(hashBranch, pack.bytes, signal);
  try {
    const stream = importBranch.pipeThrough(new DecompressionStream("gzip"));
    await importRecords(db, generation, stream, pack, signal);
    const digest = await digestPromise;
    if (digest !== pack.sha256) throw new Error("Dictionary checksum did not match. The previous dictionary is still active.");
  } catch (error) {
    await digestPromise.catch(() => undefined);
    throw error;
  }
}

function activeStack(stack: DictionaryStackManifest): ActiveStack {
  const sources = stack.dictionaryStack.sources;
  return {
    stackFingerprint: stack.dictionaryStack.fingerprint,
    dictionaries: sources.flatMap((source) => source.languages.map((language) => `${source.dictionary}:${language}`)),
    dictionaryReveal: Object.fromEntries(sources.map((source) => [source.dictionary, source.reveal])),
    dictionaryNames: {}, selected: true,
  };
}

function publicStack(pack: PackManifest): ActiveStack {
  const dictionaries = pack.dictionaries.flatMap((dictionary) =>
    uiLanguagesFrom((dictionary.languages ?? pack.languages) as GlossLanguage[]).map((language) => `${dictionary.slug}:${language}`));
  return {
    stackFingerprint: pack.contentRevision,
    dictionaries, dictionaryReveal: {}, dictionaryNames: {},
  };
}

function combinedManifest(packs: PackManifest[], contentRevision: string, artifact: string): PackManifest {
  const publicPack = packs[0]!;
  return {
    ...publicPack,
    contentRevision,
    artifact,
    bytes: packs.reduce((sum, pack) => sum + pack.bytes, 0),
    sha256: publicPack.sha256,
    counts: {
      terms: packs.reduce((sum, pack) => sum + pack.counts.terms, 0),
      kanji: packs.reduce((sum, pack) => sum + pack.counts.kanji, 0),
      sentences: packs.reduce((sum, pack) => sum + pack.counts.sentences, 0),
    },
    languages: [...new Set(packs.flatMap((pack) => pack.languages))],
    dictionaries: packs.flatMap((pack) => pack.dictionaries),
    modifications: packs.flatMap((pack) => pack.modifications),
    sources: publicPack.sources,
  };
}

function privateGeneration(packs: PackManifest[]): string | null {
  if (!packs.length) return null;
  const identity = packs.map((pack) => `${pack.dictionaries.map(({ slug }) => slug).join(",")}@${pack.contentRevision}:${pack.sha256}`).sort().join("\0");
  return `private-${bytesToHex(createSha256(new TextEncoder().encode(identity))).slice(0, 32)}`;
}

function validateStackManifest(stack: DictionaryStackManifest): DictionaryStackManifest {
  if (!stack || typeof stack !== "object" || !stack.dictionaryStack ||
      !/^[a-f0-9]{16}$/.test(stack.dictionaryStack.fingerprint) ||
      !Array.isArray(stack.dictionaryStack.sources) ||
      stack.dictionaryStack.sources.some((source) => !plainString(source.dictionary) ||
        !stringArray(source.languages) || !source.languages.length ||
        (source.reveal !== "show" && source.reveal !== "hover")) ||
      !Array.isArray(stack.packs) || stack.packs[0]?.kind !== "base" ||
      stack.packs.slice(1).some((pack) => pack.kind !== "overlay") ||
      !stringArray(stack.pendingPacks)) throw new Error("Dictionary stack manifest is invalid.");
  return stack;
}

function describeInstallError(error: unknown, stage: string | null): string {
  const name = error instanceof DOMException || error instanceof Error ? error.name : "Error";
  const message = error instanceof Error ? error.message : String(error);
  const detail = message && !/unexpected error occurred/i.test(message) ? message : name;
  return `${stage ?? "Dictionary installation"}: ${detail || "Unknown error"}`;
}

async function responseFailure(label: string, response: Response): Promise<string> {
  try {
    const problem = await response.json() as { detail?: unknown; title?: unknown };
    const detail = typeof problem.detail === "string" ? problem.detail : typeof problem.title === "string" ? problem.title : null;
    if (detail) return `${label}: ${detail}`;
  } catch {
    // Non-JSON responses fall back to the stable HTTP status below.
  }
  return `${label} failed (${response.status}).`;
}

async function importRecords(db: IDBDatabase, generation: string, stream: ReadableStream<Uint8Array>, manifest: PackManifest, signal: AbortSignal): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let headerSeen = false;
  let importedTerms = 0;
  let importedKanji = 0;
  let importedSentences = 0;
  let batch: Array<OfflineTerm | OfflineKanji | OfflineSentence> = [];
  const seenIds = new Set<string>();

  const flush = async () => {
    if (!batch.length) return;
    await writeBatch(db, generation, batch);
    batch = [];
    const expected = Math.max(1, manifest.counts.terms + manifest.counts.kanji + manifest.counts.sentences);
    reportInstallProgress(0.2 + 0.75 * ((importedTerms + importedKanji + importedSentences) / expected));
  };

  while (true) {
    if (signal.aborted) throw new DOMException("Dictionary installation cancelled.", "AbortError");
    const { value, done } = await reader.read();
    buffer += value ? decoder.decode(value, { stream: !done }) : decoder.decode();
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      if (!line) continue;
      const raw = JSON.parse(line) as { type?: string; schemaVersion?: number };
      if (signal.aborted) throw new DOMException("Dictionary installation cancelled.", "AbortError");
      if (raw.type === "header") {
        const header = raw as { type: string; schemaVersion?: number; languages?: unknown; source?: unknown };
        if (!exactKeys(header, ["type", "schemaVersion", "languages", "source"]) ||
            header.schemaVersion !== SUPPORTED_SCHEMA || !Array.isArray(header.languages) || !plainString(header.source) ||
            !header.languages.length || (header.languages as unknown[]).some((language) => typeof language !== "string" || !(language in GLOSS_TAGS))) {
          throw new Error(`Unsupported dictionary schema ${raw.schemaVersion}.`);
        }
        headerSeen = true;
      } else if (raw.type === "term") {
        const record = raw as OfflineTerm;
        validateTerm(record);
        if (db.name === PRIVATE_DB_NAME && (!manifest.dictionaries.some(({ slug }) => slug === record.dictionary) || !record.id.startsWith(`${record.dictionary}:`))) {
          throw new Error("A personal pack contains an entry from a different dictionary.");
        }
        if (seenIds.has(record.id)) throw new Error(`Dictionary contains duplicate record id ${record.id}.`);
        seenIds.add(record.id);
        batch.push(record);
        importedTerms += 1;
      } else if (raw.type === "kanji") {
        const record = raw as OfflineKanji;
        validateKanji(record);
        if (seenIds.has(record.id)) throw new Error(`Dictionary contains duplicate record id ${record.id}.`);
        seenIds.add(record.id);
        batch.push(record);
        importedKanji += 1;
      } else if (raw.type === "sentence") {
        const record = raw as OfflineSentence;
        validateSentence(record);
        if (seenIds.has(record.id)) throw new Error(`Dictionary contains duplicate record id ${record.id}.`);
        seenIds.add(record.id);
        batch.push(record);
        importedSentences += 1;
      } else {
        throw new Error("Dictionary contains an unknown record type.");
      }
      if (batch.length >= IMPORT_BATCH) await flush();
    }
    if (done) break;
  }
  if (buffer.trim()) throw new Error("Dictionary ended with an incomplete record.");
  await flush();
  if (!headerSeen) throw new Error("Dictionary header is missing.");
  if (importedTerms !== manifest.counts.terms || importedKanji !== manifest.counts.kanji ||
      importedSentences !== manifest.counts.sentences) {
    throw new Error("Dictionary record counts did not match its manifest.");
  }
}

async function writeBatch(db: IDBDatabase, generation: string, records: Array<OfflineTerm | OfflineKanji | OfflineSentence>): Promise<void> {
  const transaction = db.transaction(["terms", "kanji", "sentences"], "readwrite");
  const terms = transaction.objectStore("terms");
  const kanji = transaction.objectStore("kanji");
  const sentences = transaction.objectStore("sentences");
  for (const record of records) {
    if (record.type === "term") {
      terms.put({ ...record, generation, pk: `${generation}\0${record.id}`, keys: lookupKeysFor(record, generation) });
    } else if (record.type === "kanji") {
      kanji.put({ ...record, generation, pk: `${generation}\0${record.char}` });
    } else {
      sentences.put({ ...record, generation, pk: `${generation}\0${record.id}` });
    }
  }
  await transactionDone(transaction);
}

// The keys a term answers to, for the multiEntry index. Normalized, because
// every probe arrives normalized: a raw key like "Ｔシャツ" would be unreachable
// once a query becomes "Tシャツ". Generation-prefixed so one index spans the
// staged and active generations without them colliding.
function lookupKeysFor(record: OfflineTerm, generation: string): string[] {
  const keys = [record.headword, ...record.expressions.map((item) => item.text), ...record.readings.map((item) => item.text)]
    .map(normalize)
    .filter(Boolean)
    .map((key) => `${generation}\0${key}`);
  return [...new Set(keys)];
}

function openPublicDatabase(): Promise<IDBDatabase> {
  return openDictionaryDatabase("public");
}

function openPrivateDatabase(): Promise<IDBDatabase> {
  return openDictionaryDatabase("private");
}

async function privateDatabaseIfPresent(): Promise<IDBDatabase | undefined> {
  if (privateDatabaseAbsent) return;
  if (privateDatabasePromise) return privateDatabasePromise;
  const databases = await indexedDB.databases();
  if (!databases.some(({ name }) => name === PRIVATE_DB_NAME)) {
    privateDatabaseAbsent = true;
    return;
  }
  return openPrivateDatabase();
}

function openDictionaryDatabase(kind: "public" | "private"): Promise<IDBDatabase> {
  const existing = kind === "public" ? publicDatabasePromise : privateDatabasePromise;
  if (existing) return existing;
  const name = kind === "public" ? PUBLIC_DB_NAME : PRIVATE_DB_NAME;
  if (kind === "private") privateDatabaseAbsent = false;
  const promise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, DB_VERSION);
    request.onupgradeneeded = (event) => {
      try {
        const db = request.result;
        const transaction = request.transaction as IDBTransaction;
        if (typeof location !== "undefined" && /^(moz|chrome)-extension:$/.test(location.protocol)) {
          console.info("[Shirabe dictionary] upgrading IndexedDB", { name, from: event.oldVersion, to: DB_VERSION });
        }
        const metaStore = ensureStore(db, transaction, "meta", "key");
        ensureIndex(metaStore, "key", "key", { unique: true });
        const terms = ensureStore(db, transaction, "terms", "pk");
        ensureIndex(terms, "generation", "generation");
        ensureIndex(terms, "dictionary", "dictionary");
        // Every writing/reading a term answers to, indexed straight off the
        // record. A separate lookups table cost a row per key: 1.9M extra puts
        // on the full pack, ~2 of every 3 writes during install. And forced
        // each probe into two queries (keys → ids → records). multiEntry is the
        // same join, maintained by the engine, and returns the record itself.
        ensureIndex(terms, "lookupKeys", "keys", { multiEntry: true });
        const kanji = ensureStore(db, transaction, "kanji", "pk");
        ensureIndex(kanji, "generation", "generation");
        // Example sentences live in their own store, keyed like everything else by
        // generation, because a term cites them by id: one Tatoeba line is an
        // example for dozens of words, and inlining it would ship it dozens of times.
        const sentences = ensureStore(db, transaction, "sentences", "pk");
        ensureIndex(sentences, "generation", "generation");
      } catch (error) {
        console.error("[Shirabe dictionary] IndexedDB upgrade handler failed", error);
        throw error;
      }
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => {
        request.result.close();
        setDatabasePromise(kind, null);
        setGenerationCache(request.result, null);
        if (kind === "public") audioRecipeCache = undefined;
        else activeStackCache = null;
        lookupProbeCache.clear();
      };
      resolve(request.result);
    };
    request.onerror = () => {
      setDatabasePromise(kind, null);
      reject(tracedError("IndexedDB open request failed", request.error));
    };
    request.onblocked = () => {
      setDatabasePromise(kind, null);
      reject(new Error("Close other Shirabe Reader pages so offline dictionary storage can be upgraded."));
    };
  });
  setDatabasePromise(kind, promise);
  return promise;
}

function setDatabasePromise(kind: "public" | "private", value: Promise<IDBDatabase> | null): void {
  if (kind === "public") publicDatabasePromise = value;
  else privateDatabasePromise = value;
}

async function deleteDictionaryDatabase(kind: "public" | "private"): Promise<void> {
  if (kind === "private") disablePrivateDictionaryLookups();
  const promise = kind === "public" ? publicDatabasePromise : privateDatabasePromise;
  if (promise) (await promise).close();
  setDatabasePromise(kind, null);
  const name = kind === "public" ? PUBLIC_DB_NAME : PRIVATE_DB_NAME;
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error("Could not remove the local dictionary."));
    request.onblocked = () => reject(new Error("Close other Shirabe Reader pages and try again."));
  });
  if (kind === "public") {
    publicGenerationCache = null;
    audioRecipeCache = undefined;
  }
}

export function disablePrivateDictionaryLookups(): void {
  privateActivationEpoch += 1;
  privatePacksCache = null;
  privateDatabaseAbsent = true;
  activeStackCache = null;
  lookupProbeCache.clear();
}

function tracedError(context: string, error: unknown): Error {
  const candidate = error as (Error & { code?: unknown }) | null | undefined;
  const name = candidate?.name || typeof error;
  const message = candidate?.message || String(error ?? "no browser error was provided");
  const code = candidate?.code == null ? "" : ` code=${String(candidate.code)}`;
  const stack = candidate?.stack ? `\noriginal stack:\n${candidate.stack}` : "";
  const traced = new Error(`${context}: ${name}${code}: ${message}${stack}`) as Error & { cause?: unknown };
  traced.cause = error;
  return traced;
}

function ensureStore(db: IDBDatabase, transaction: IDBTransaction, name: string, keyPath: string): IDBObjectStore {
  return db.objectStoreNames.contains(name)
    ? transaction.objectStore(name)
    : db.createObjectStore(name, { keyPath });
}

function ensureIndex(store: IDBObjectStore, name: string, keyPath: string | string[], options?: IDBIndexParameters): void {
  if (!store.indexNames.contains(name)) store.createIndex(name, keyPath, options);
}

async function meta<T>(db: IDBDatabase, key: string): Promise<T | undefined> {
  const row = await requestResult<{ key: string; value: T } | undefined>(db.transaction("meta").objectStore("meta").get(key));
  return row?.value;
}

async function activeGeneration(db: IDBDatabase): Promise<string | undefined> {
  const cached = publicGenerationCache;
  if (cached !== null) return cached;
  const [generation, manifest] = await Promise.all([
    meta<string>(db, "activeGeneration"), meta<PackManifest>(db, "manifest"),
  ]);
  if (!generation || !manifest || manifest.contentRevision !== generation) {
    setGenerationCache(db, undefined);
    return;
  }
  try {
    validateManifest(manifest);
  } catch {
    setGenerationCache(db, undefined);
    return;
  }
  setGenerationCache(db, generation);
  return generation;
}

async function activePublicGeneration(db: IDBDatabase): Promise<string | undefined> {
  const generation = await activeGeneration(db);
  if (!generation) return;
  if (!activeStackCache) {
    const stored = await storedActiveStack();
    if (stored) activeStackCache = stored;
    else {
      const manifest = await meta<PackManifest>(db, "manifest");
      if (manifest) activeStackCache = publicStack(manifest);
    }
  }
  return generation;
}

async function storedActiveStack(): Promise<ActiveStack | undefined> {
  const publicDb = await openPublicDatabase();
  const local = await meta<ActiveStack>(publicDb, "localStack");
  if (local) return local;
  return installedActiveStack();
}

async function installedActiveStack(): Promise<ActiveStack | undefined> {
  const db = await privateDatabaseIfPresent();
  if (!db) return;
  const stack = await meta<InstalledStack>(db, "stack");
  if (!stack) return;
  const revision = privateGeneration((await installedPrivatePacks(db)).map((pack) => pack.manifest));
  return stack.privateRevision === revision ? stack : { ...stack, stackFingerprint: "" };
}

async function activePrivateManifest(): Promise<PackManifest | undefined> {
  const db = await privateDatabaseIfPresent();
  if (!db) return;
  const packs = (await installedPrivatePacks(db)).map((pack) => pack.manifest);
  const revision = privateGeneration(packs);
  return revision ? combinedManifest(packs, revision, "dictionary-overlay.ndjson.gz") : undefined;
}

function setGenerationCache(db: IDBDatabase, generation: string | undefined | null): void {
  if (db.name === PUBLIC_DB_NAME) publicGenerationCache = generation;
  else privatePacksCache = null;
}

async function audioRecipe(db: IDBDatabase): Promise<PackManifest["audio"] | null> {
  if (audioRecipeCache !== undefined) return audioRecipeCache;
  const stored = (await meta<PackManifest>(db, "manifest"))?.audio;
  audioRecipeCache = validAudioRecipe(stored) ? stored : null;
  return audioRecipeCache;
}

// The clip for a reading at one accent: the same digest `Audio::Clip#digest`
// computes, so the file both sides name is the same one on the CDN. Cached
// because a page repeats its common words, and hashing is the only work here.
const clipUrlCache = new BoundedCache<string>(2_000);
async function clipUrl(recipe: PackManifest["audio"], reading: string, downstep: number, voice?: string): Promise<string | null> {
  const speaker = recipe.voices[voice ?? recipe.defaultVoice] ?? recipe.voices[recipe.defaultVoice];
  const key = `${reading}\0${downstep}\0${speaker}`;
  const cached = clipUrlCache.get(key);
  if (cached) return cached;
  // Content scripts on an http: page have no SubtleCrypto (it needs a secure
  // context). Lookups run in the worker, which always has one: but a missing
  // digest must read as "no clip", never as a broken URL.
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const input = [reading, String(downstep), String(speaker), String(recipe.engineVersion), recipe.salt].join(recipe.separator);
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(input));
  const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const url = `${recipe.baseUrl}/${recipe.path}/${hex}.${recipe.extension}`;
  clipUrlCache.set(key, url);
  return url;
}

// Only a definition on its way to a popup gets clip URLs and example sentences:
// a lookup ranks many candidates and keeps one, so doing this for each would
// be digests and reads thrown away.
async function forPopup(
  db: IDBDatabase, generation: string, definition: PendingDefinition | null, languages: readonly GlossLanguage[], voice?: string,
): Promise<Definition | null> {
  if (!definition) return null;
  const source = normalize(definition.sourceForm ?? definition.headword);
  const literalForm = [source, ...searchReadings(source)].flatMap(lookupVariants)
    .some((variant) => variant.text === normalize(definition.headword));
  const [pitch, examples, copula, adjective, lexicalAdverb, imperative] = await Promise.all([
    clipUrlsFor(db, definition, voice),
    examplesFor(db, generation, definition, languages),
    !definition.inflection?.length && literalForm ? copulaBaseHit(db, generation, definition) : undefined,
    adjectiveHead(db, generation, definition),
    !definition.inflection?.length ? lexicalAdverbBase(db, generation, definition) : undefined,
    !definition.inflection?.length ? referencedImperativeBase(db, generation, definition) : undefined,
  ]);
  const adverbial = !definition.inflection?.length && literalForm && adjective
    ? deinflect(source).find((form) => form.term === adjective && form.inflections.includes("adverbial"))
    : undefined;
  const { exampleIds: _ids, inflectionClass: _class, occurrenceReading: _occurrenceReading, rankFrequency: _rankFrequency, studyHeadword, ...rest } = definition;
  const lexicalBase = lexicalAdverb ?? imperative;
  const inflections = copula?.candidate.reasons ?? lexicalBase?.candidate.reasons
    ?? adverbial?.inflections.map(inflectionLabel) ?? definition.inflection ?? [];
  const ranuki = definition.senses.some((sense) => sense.posCodes?.some((pos) => pos === "v1" || pos === "vk"));
  return { ...rest, pitch, examples, baseForm: studyHeadword,
    inflection: displayInflections(inflections.map((reason) => ranuki && reason === "potential" ? "potential_ranuki" : reason)),
    ...(lexicalBase ? { inflectionBase: lexicalBase.candidate.text } : {}),
    ...(adverbial ? { inflectionBase: adjective! } : {}),
    ...(copula ? { inflectionBase: copula.term.headword,
      baseForm: copula.term.headword, baseReading: copula.term.readings[0]?.text } : {}),
  };
}

async function clipUrlsFor(db: IDBDatabase, definition: PendingDefinition, voice?: string): Promise<Definition["pitch"]> {
  const reading = definition.reading;
  if (!definition.pitch.length || !reading) return definition.pitch;
  const recipe = await audioRecipe(db);
  if (!recipe) return definition.pitch;
  return Promise.all(definition.pitch.map(async (pattern) => (
    { ...pattern, audioUrl: await clipUrl(recipe, reading, pattern.downstep, voice) }
  )));
}

// The term cites its examples by id: one Tatoeba line illustrates dozens of
// words, so the pack stores each once.
async function examplesFor(
  db: IDBDatabase, generation: string, definition: PendingDefinition, languages: readonly GlossLanguage[],
): Promise<Definition["examples"]> {
  const ids = definition.exampleIds;
  if (!ids?.length) return definition.examples;
  const stored = await Promise.all(ids.map((id) => getSentenceByPk(db, generation, id)));
  return stored.filter((sentence): sentence is Stored<OfflineSentence> => !!sentence).map((sentence) => ({
    japanese: sentence.japanese,
    translation: withEnglishFallback(languages).map((language) => sentence.translations[language]).find(Boolean) ?? null,
    // Surface and lemma only. The pack also stores a reading and a POS per
    // token, which the popup would have to draw furigana with and does not: the
    // example is one line of context, not a second parse of the page.
    ...(sentence.tokens ? { tokens: sentence.tokens.map((token) =>
      token.lemma ? { surface: token.surface, lemma: token.lemma } : { surface: token.surface }) } : {}),
  }));
}

async function setMeta(db: IDBDatabase, key: string, value: unknown): Promise<void> {
  const transaction = db.transaction("meta", "readwrite");
  transaction.objectStore("meta").put({ key, value });
  await transactionDone(transaction);
}

async function activateGeneration(db: IDBDatabase, generation: string, manifest: PackManifest, previous?: string): Promise<void> {
  const transaction = db.transaction("meta", "readwrite");
  const metaStore = transaction.objectStore("meta");
  if (previous && previous !== generation) metaStore.put({ key: "previousGeneration", value: previous });
  metaStore.put({ key: "manifest", value: manifest });
  metaStore.put({ key: "activeGeneration", value: generation });
  await transactionDone(transaction);
}

async function deleteMeta(db: IDBDatabase, key: string): Promise<void> {
  const transaction = db.transaction("meta", "readwrite");
  transaction.objectStore("meta").delete(key);
  await transactionDone(transaction);
}

async function getByPk<T>(db: IDBDatabase, store: string, key: string): Promise<T | undefined> {
  return requestResult(db.transaction(store).objectStore(store).get(key));
}

async function getTermByPk(db: IDBDatabase, generation: string, entry: string): Promise<Stored<OfflineTerm> | undefined> {
  const privateDb = await privateDatabaseIfPresent();
  const personal = privateDb ? (await installedPrivatePacks(privateDb)).find((pack) => entry.startsWith(`${pack.manifest.dictionaries[0]!.slug}:`)) : undefined;
  const [published, uploaded] = await Promise.all([
    personal ? undefined : getByPk<Stored<OfflineTerm>>(db, "terms", `${generation}\0${entry}`),
    privateDb && personal ? getByPk<Stored<OfflineTerm>>(privateDb, "terms", `${personal.generation}\0${entry}`) : undefined,
  ]);
  return [published, uploaded].find((term) => !!term && dictionaryEnabled(term.dictionary));
}

async function getSentenceByPk(db: IDBDatabase, generation: string, id: string): Promise<Stored<OfflineSentence> | undefined> {
  const privateDb = await privateDatabaseIfPresent();
  const packs = privateDb ? (await installedPrivatePacks(privateDb)).filter((pack) => pack.manifest.counts.sentences > 0 && dictionaryEnabled(pack.manifest.dictionaries[0]!.slug)) : [];
  const published = getByPk<Stored<OfflineSentence>>(db, "sentences", `${generation}\0${id}`);
  const personal = privateDb && packs.length ? packs.map((pack) => getByPk<Stored<OfflineSentence>>(privateDb, "sentences", `${pack.generation}\0${id}`)) : [];
  return (await Promise.all(personal)).find((sentence) => !!sentence) ?? await published;
}

async function clearGeneration(db: IDBDatabase, generation: string): Promise<void> {
  for (const store of ["terms", "kanji", "sentences"]) await deleteGenerationRows(db, store, generation);
}

async function cleanupOtherGenerations(db: IDBDatabase, retained: Set<string>): Promise<void> {
  for (const store of ["terms", "kanji", "sentences"]) {
    const generations = await generationsInStore(db, store);
    for (const generation of generations) {
      if (!retained.has(generation)) await deleteGenerationRows(db, store, generation);
    }
  }
}

function generationsInStore(db: IDBDatabase, storeName: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName);
    const generations: string[] = [];
    const request = transaction.objectStore(storeName).index("generation").openKeyCursor(null, "nextunique");
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      generations.push(String(cursor.key));
      cursor.continue();
    };
    transaction.oncomplete = () => resolve(generations);
    transaction.onerror = () => reject(transaction.error ?? new Error("Dictionary cleanup failed."));
    transaction.onabort = () => reject(transaction.error ?? new Error("Dictionary cleanup was aborted."));
  });
}

async function deleteGenerationRows(db: IDBDatabase, storeName: string, generation: string): Promise<void> {
  const transaction = db.transaction(storeName, "readwrite");
  transaction.objectStore(storeName).delete(IDBKeyRange.bound(`${generation}\0`, `${generation}\u0001`, false, true));
  await transactionDone(transaction);
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Dictionary database transaction failed."));
    transaction.onabort = () => reject(transaction.error ?? new Error("Dictionary database transaction was aborted."));
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Dictionary database request failed."));
  });
}

function validateManifest(manifest: PackManifest): void {
  if (manifest.schemaVersion !== SUPPORTED_SCHEMA) throw new Error(`This dictionary needs a newer Shirabe Reader (schema ${manifest.schemaVersion}).`);
  if (Number.isInteger(manifest.buildRecipeVersion) && manifest.buildRecipeVersion < MINIMUM_PACK_RECIPE) {
    throw new Error("This dictionary pack is outdated. Rebuild it before installing.");
  }
  if (!/^\d+\.\d+\.\d+$/.test(manifest.minimumExtensionVersion) || compareVersions(manifest.minimumExtensionVersion, __EXTENSION_VERSION__) > 0) {
    throw new Error(`This dictionary needs Shirabe Reader ${manifest.minimumExtensionVersion} or newer.`);
  }
  const download = httpUrl(manifest.downloadUrl);
  if (!Number.isInteger(manifest.buildRecipeVersion) || manifest.buildRecipeVersion < 1 ||
      !/^[a-f0-9]{64}$/.test(manifest.sha256) || !download || !["http:", "https:"].includes(download.protocol) ||
      manifest.compression !== "gzip" || manifest.mediaType !== "application/x-ndjson" ||
      !plainString(manifest.contentRevision) || !Number.isFinite(Date.parse(manifest.builtAt)) ||
      !/^[A-Za-z0-9._-]+\.ndjson\.gz$/.test(manifest.artifact) ||
      !Number.isSafeInteger(manifest.bytes) || manifest.bytes <= 0 || !validCounts(manifest.counts) ||
      !Array.isArray(manifest.languages) || !manifest.languages.length || manifest.languages.some((language) => !(language in GLOSS_TAGS)) ||
      !Array.isArray(manifest.dictionaries) || manifest.dictionaries.some((item) => !plainString(item.slug) ||
        (item.version != null && !plainString(item.version)) ||
        (item.languages != null && (!stringArray(item.languages) || !item.languages.length ||
          item.languages.some((language) => !(language in GLOSS_TAGS))))) ||
      !stringArray(manifest.modifications) || !Array.isArray(manifest.sources) ||
      manifest.sources.some((source) => !plainString(source.name) || !plainString(source.license) || !httpUrl(source.url) || (source.licenseUrl != null && !httpUrl(source.licenseUrl))) ||
      !validAudioRecipe(manifest.audio)) {
    throw new Error("Dictionary manifest is invalid.");
  }
}

// The recipe names files in OUR bucket and nowhere else: `baseUrl` faces the same
// guard the background fetch does (`isR2AudioUrl`), and the rest of the URL is a
// hex digest we compute plus a path segment with no separators: so a tampered
// manifest cannot turn a play button into a request to somebody else's host.
function validAudioRecipe(value: unknown): value is PackManifest["audio"] {
  if (!value || typeof value !== "object" || !exactKeys(value, ["baseUrl", "path", "extension", "separator", "engineVersion", "salt", "defaultVoice", "voices"])) return false;
  const audio = value as Record<string, unknown>;
  const voices = audio.voices;
  return r2AudioUrl(`${audio.baseUrl}/`) &&
    /^[a-z]+$/.test(String(audio.path)) && /^[a-z0-9]+$/.test(String(audio.extension)) &&
    plainString(audio.separator) && audio.separator.length === 1 &&
    Number.isInteger(audio.engineVersion) && plainString(audio.salt) && plainString(audio.defaultVoice) &&
    !!voices && typeof voices === "object" && !Array.isArray(voices) &&
    Object.entries(voices).every(([name, speaker]) => /^[a-z]+$/.test(name) && Number.isInteger(speaker)) &&
    audio.defaultVoice in voices;
}

function validCounts(value: unknown): value is PackManifest["counts"] {
  if (!value || typeof value !== "object" || Array.isArray(value) || !exactKeys(value, ["terms", "kanji", "sentences"])) return false;
  const counts = value as Record<string, unknown>;
  return [counts.terms, counts.kanji, counts.sentences].every((count) => Number.isSafeInteger(count) && Number(count) >= 0);
}

function compareVersions(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return 0;
}

function validateTerm(term: OfflineTerm): void {
  const allowed = new Set(["type", "id", "dictionary", "headword", "expressions", "readings", "senses", "sourceHeadwords", "pitch", "frequencies", "jlpt", "examples"]);
  if (Object.keys(term).some((key) => !allowed.has(key)) || !plainString(term.id) || !plainString(term.dictionary) || !plainString(term.headword) ||
      !Array.isArray(term.expressions) || !term.expressions.length || term.expressions.some((item) => !exactKeys(item, ["text", "script", "common", "tags", "inflectionClass"]) || !plainString(item.text) || !plainString(item.script) || typeof item.common !== "boolean" || !stringArray(item.tags) || (item.inflectionClass !== undefined && (!plainString(item.inflectionClass) || !posConditionFlags([item.inflectionClass])))) ||
      !Array.isArray(term.readings) || term.readings.some((item) => !exactKeys(item, ["text", "kind", "appliesTo"]) || !plainString(item.text) || !plainString(item.kind) || (item.appliesTo != null && !stringArray(item.appliesTo))) ||
      !Array.isArray(term.senses) || !term.senses.length || term.senses.some((sense) => !validSense(sense)) ||
      (term.sourceHeadwords != null && !sourceHeadwordArray(term.sourceHeadwords)) ||
      (term.pitch != null && (!Array.isArray(term.pitch) || term.pitch.some((item) => !exactKeys(item, ["text", "reading", "downstep"]) || !plainString(item.text) || !plainString(item.reading) || !Number.isInteger(item.downstep)))) ||
      (term.examples != null && !stringArray(term.examples)) ||
      (term.frequencies != null && (!Array.isArray(term.frequencies) || term.frequencies.some((item) => !exactKeys(item, ["source", "text", "reading", "rank"]) || !plainString(item.source) || !plainString(item.text) || (item.reading !== null && !plainString(item.reading)) || !Number.isFinite(item.rank)))) ||
      (term.jlpt != null && (!Number.isInteger(term.jlpt) || term.jlpt < 1 || term.jlpt > 5))) {
    throw new Error("Dictionary term record is invalid.");
  }
  rejectUnsafeStructuredContent(term);
}

// A sense's own keys, checked against a fixed set like the rest of the record.
// `notes` and `xrefs` are optional (schema 5) and absent on most senses, so the
// shape they take when present is what there is to check.
function validSense(sense: OfflineSense): boolean {
  const allowed = new Set(["glosses", "glossTitles", "usages", "label", "depth", "partsOfSpeech", "fields", "misc", "dialects", "restrictions", "notes", "xrefs", "sourceTags", "scopedTags"]);
  return !Object.keys(sense).some((key) => !allowed.has(key)) &&
    glossMap(sense.glosses, new Set(Object.keys(GLOSS_TAGS))) &&
    (sense.glossTitles == null || glossTitleMap(sense.glossTitles, sense.glosses)) &&
    (sense.usages == null || usageMap(sense.usages)) &&
    (sense.label === undefined || plainString(sense.label)) &&
    (sense.depth === undefined || (Number.isSafeInteger(sense.depth) && sense.depth >= 0 && sense.depth <= 2)) &&
    [sense.partsOfSpeech, sense.fields, sense.misc, sense.dialects, sense.restrictions].every(stringArray) &&
    (sense.notes == null || glossMap(sense.notes, new Set(Object.keys(GLOSS_TAGS)))) &&
    (sense.sourceTags == null || sourceTagArray(sense.sourceTags)) &&
    (sense.scopedTags == null || scopedTagArray(sense.scopedTags)) &&
    (sense.xrefs == null || (Array.isArray(sense.xrefs) && sense.xrefs.every((xref) =>
      exactKeys(xref, ["kind", "text", "reading", "label"]) && plainString(xref.kind) && plainString(xref.text) &&
      (xref.reading == null || plainString(xref.reading)) && (xref.label == null || plainString(xref.label)))));
}

function scopedTagArray(value: unknown): value is NonNullable<OfflineSense["scopedTags"]> {
  return Array.isArray(value) && value.length <= 128 && value.every((tag) =>
    !!tag && typeof tag === "object" && !Array.isArray(tag) && exactKeys(tag, ["category", "code", "scope"]) &&
    plainString(tag.category) && plainString(tag.code) &&
    (tag.scope === "entry" || tag.scope === "group" || tag.scope === "sense")
  );
}

function sourceTagArray(value: unknown): value is SourceTag[] {
  return Array.isArray(value) && value.length <= 128 && value.every((tag) =>
    !!tag && typeof tag === "object" && !Array.isArray(tag) && exactKeys(tag, ["name", "category", "notes", "order", "score"]) &&
    plainString(tag.name) && sourceCategory(tag.category) &&
    (tag.notes === undefined || sourceNote(tag.notes)) &&
    Number.isFinite(tag.order) && Number.isFinite(tag.score)
  );
}

function sourceHeadwordArray(value: unknown): value is SourceHeadword[] {
  return Array.isArray(value) && value.length <= 128 && value.every((headword) =>
    !!headword && typeof headword === "object" && !Array.isArray(headword) && exactKeys(headword, ["text", "reading", "tags", "rules", "score"]) &&
    plainString(headword.text) && plainString(headword.reading) && sourceTagArray(headword.tags) && stringArray(headword.rules) && Number.isFinite(headword.score)
  );
}

function sourceCategory(value: unknown): value is string {
  return typeof value === "string" && value.length <= 20_000 && !value.includes("\0");
}

function sourceNote(value: unknown): value is string {
  return typeof value === "string" && value.length <= 20_000 && !value.includes("\0");
}

function validateKanji(kanji: OfflineKanji): void {
  const allowed = new Set(["type", "id", "char", "readings", "meanings", "strokes", "grade", "jlpt", "frequency"]);
  if (Object.keys(kanji).some((key) => !allowed.has(key)) || !plainString(kanji.id) || !plainString(kanji.char) || [...kanji.char].length !== 1 ||
      !glossMap(kanji.readings, new Set(["on", "kun", "nanori", "pinyin", "korean_r", "korean_h", "vietnam"])) ||
      !glossMap(kanji.meanings, new Set(Object.keys(GLOSS_TAGS))) ||
      [kanji.strokes, kanji.grade, kanji.jlpt, kanji.frequency].some((value) => value != null && (!Number.isInteger(value) || value < 0))) {
    throw new Error("Dictionary kanji record is invalid.");
  }
  rejectUnsafeStructuredContent(kanji);
}

function validateSentence(sentence: OfflineSentence): void {
  if (!exactKeys(sentence, ["type", "id", "japanese", "translations", "tokens"]) ||
      !plainString(sentence.id) || !plainString(sentence.japanese) ||
      !sentence.translations || typeof sentence.translations !== "object" || Array.isArray(sentence.translations) ||
      !Object.entries(sentence.translations).every(([language, text]) => language in GLOSS_TAGS && plainString(text)) ||
      !validSentenceTokens(sentence)) {
    throw new Error("Dictionary sentence record is invalid.");
  }
  rejectUnsafeStructuredContent(sentence);
}

// The shipped cut, if this pack carries one. Surfaces must rejoin to the line
// exactly, or the tokens describe some other sentence and drawing the line
// through them would silently show the learner text that is not there.
function validSentenceTokens(sentence: OfflineSentence): boolean {
  if (sentence.tokens === undefined) return true;
  if (!Array.isArray(sentence.tokens) || sentence.tokens.length === 0) return false;

  return sentence.tokens.every((token) =>
    token && typeof token === "object" && !Array.isArray(token) &&
    exactKeys(token, ["surface", "reading", "lemma", "pos"]) &&
    plainString(token.surface) &&
    (["reading", "lemma", "pos"] as const).every((key) => token[key] === undefined || plainString(token[key]))
  ) && sentence.tokens.map((token) => token.surface).join("") === sentence.japanese;
}

function plainString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 20_000 && !value.includes("\0");
}

function httpUrl(value: unknown): URL | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url : null;
  } catch {
    return null;
  }
}

function r2AudioUrl(value: unknown): boolean {
  const url = httpUrl(value);
  return url?.protocol === "https:" && url.hostname === "cdn.shirabe.org" && url.pathname.startsWith("/audio/");
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 5_000 && value.every(plainString);
}

function glossMap(value: unknown, keys: Set<string>): value is Record<string, string[]> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.entries(value).every(([key, items]) => keys.has(key) && stringArray(items));
}

function glossTitleMap(value: unknown, glosses: Record<string, string[]>): value is Record<string, Array<string | null>> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every((key) => key in GLOSS_TAGS && Object.prototype.hasOwnProperty.call(glosses, key)) &&
    Object.keys(value).length === Object.keys(glosses).length &&
    Object.entries(value).every(([key, items]) => Array.isArray(items) && items.length === glosses[key]!.length && items.length <= 5_000 &&
      items.every((item) => item === null || plainString(item)));
}

function usageMap(value: unknown): value is Record<string, Array<{ text: string; title?: string }>> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.entries(value).every(([key, items]) => key in GLOSS_TAGS && Array.isArray(items) && items.length <= 5_000 &&
      items.every((item) => !!item && typeof item === "object" && !Array.isArray(item) && exactKeys(item, ["text", "title"]) &&
        plainString(item.text) && (item.title === undefined || plainString(item.title))));
}

function exactKeys(value: object, allowed: string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

// `url(` and `on…=` must only match a real CSS/HTML construct. Without a leading
// word boundary they also match ordinary glosses: "to hurl (at)" and "to curl
// (hair)" both contain "url (": which aborted the whole install on four real
// JMdict entries.
const UNSAFE_STRUCTURED_CONTENT = /<\/?[a-z][^>]*>|\bon\w+\s*=|javascript:|data:text\/html|@import\b|\burl\s*\(/i;

function rejectUnsafeStructuredContent(value: unknown): void {
  if (UNSAFE_STRUCTURED_CONTENT.test(JSON.stringify(value))) {
    throw new Error("Dictionary record contains executable structured content.");
  }
}

async function sha256Stream(stream: ReadableStream<Uint8Array>, expectedBytes: number, signal: AbortSignal): Promise<string> {
  const hash = createSha256.create();
  const reader = stream.getReader();
  let received = 0;
  while (true) {
    if (signal.aborted) throw new DOMException("Dictionary installation cancelled.", "AbortError");
    const { value, done } = await reader.read();
    if (done) break;
    hash.update(value);
    received += value.byteLength;
    reportInstallProgress(Math.max(installProgress, 0.18 * Math.min(1, received / Math.max(1, expectedBytes))));
  }
  return bytesToHex(hash.digest());
}

function normalize(text: string): string {
  return text.normalize("NFKC").trim();
}

function prefixesLongestFirst(text: string): string[] {
  const chars = [...text];
  return Array.from({ length: chars.length }, (_, index) => chars.slice(0, chars.length - index).join(""));
}

function score(hit: LookupHit, source: string): number {
  const expressions = hit.term.expressions;
  const exact = expressions.some((expression) => expression.text === source) ? 10_000 : 0;
  const common = expressions.some((expression) => expression.common) ? 1_000 : 0;
  const rank = frequencyForHit(hit);
  const frequency = rank === null ? 0 : Math.max(0, 1_000 - rank / 100);
  // Penalise folded/collapsed spellings so a verbatim match wins.
  const processing = (hit.candidate.processingCost ?? 0) * 3_000;
  return exact + common + frequency + hit.prefixLength * 10 - hit.candidate.reasons.length - processing;
}

// The senses ONCE, each carrying its meaning in every language the reader asked
// for. It used to be the whole list per language: an entry with eight senses and
// two languages rendered sixteen, the second eight a repeat of the first with
// different words in them, and the sense picker offered sixteen boxes for eight
// meanings (whose `position` it then read off the array index, so the second
// eight scoped a save to senses the word does not have).
//
// `exampleIds` never leaves this module: `forPopup` trades it for the sentences
// themselves, and everything downstream sees a plain Definition.
type PendingDefinition = Definition & { exampleIds?: string[]; baseForm: string; studyHeadword: string; inflectionClass?: string; occurrenceReading?: string | null; rankFrequency: number | null };

function scopedChips(sense: OfflineSense, scope: SenseScope): SenseChip[] {
  const annotations = sense.scopedTags?.filter((tag) => tag.scope === scope) ?? [];
  if (!annotations.length) return [];
  const pos = posChips(annotations.filter((tag) => tag.category === "part_of_speech").map((tag) => tag.code))
    .map((chip) => ({ ...chip, scope }));
  const tags = tagChips({
    fields: annotations.filter((tag) => tag.category === "field").map((tag) => tag.code),
    misc: annotations.filter((tag) => tag.category === "misc").map((tag) => tag.code),
    dialects: annotations.filter((tag) => tag.category === "dialect").map((tag) => tag.code),
  }).map((chip) => ({ ...chip, scope }));
  return [...pos, ...tags];
}

function senseChipsFor(sense: OfflineSense, scope: SenseScope): SenseChip[] {
  if (sense.scopedTags?.length) return scopedChips(sense, scope);
  if (scope !== "sense") return [];
  return [...posChips(sense.partsOfSpeech), ...tagChips(sense)];
}

function uniqueSenseChips(chips: SenseChip[]): SenseChip[] {
  return chips.filter((chip, index) => chips.findIndex((other) =>
    other.category === chip.category && other.code === chip.code && other.scope === chip.scope) === index);
}

function termDefinition(hit: LookupHit, languages: readonly GlossLanguage[], apiBase: string): PendingDefinition {
  const term = hit.term;
  const sourceLanguages = activeStackCache?.selected ? activeStackCache.dictionaries.filter((source) => source.startsWith(`${term.dictionary}:`))
    .map((source) => source.split(":")[1]!) : undefined;
  const selected = sourceLanguages?.flatMap((language) => language in GLOSS_TAGS
    ? [language as GlossLanguage] : glossLanguagesFrom([language]));
  const blocks = selected?.length ? selected : (languages.length ? languages : ["eng" as const]);
  const entryTags = uniqueSenseChips(term.senses.flatMap((sense) => senseChipsFor(sense, "entry")));
  const senses: Sense[] = term.senses.flatMap((sense, position) => {
    const glosses = glossRows(sense, blocks);
    const usages = usageRows(sense, blocks);
    const notes = noteRows(sense, blocks);
    const xrefs = crossReferences(sense.xrefs ?? []);
    if (!glosses.length && !usages.length && !notes.length && !xrefs.length) return [];
    return [{
      // The server's handle for this sense. The pack writes an entry's senses in
      // the server's order and drops only one with no content in its languages,
      // so the index is that dictionary's own number unless such a sense comes first.
      ref: `${term.dictionary}#${position}`,
      position,
      sourceEntry: term.id,
      dictionary: dictionaryName(term.dictionary),
      ...(activeStackCache?.dictionaryReveal[term.dictionary] === "hover" ? { covered: true } : {}),
      ...(sense.label ? { label: sense.label } : {}),
      ...(sense.depth !== undefined ? { depth: sense.depth } : {}),
      // Pack stores raw JMdict codes (v5r, vi, uk…); resolve to the same
      // short labels the site chips show so offline popups match the web.
      partsOfSpeech: senseChipsFor(sense, "sense").filter((chip) => chip.category === "pos"),
      posCodes: sense.partsOfSpeech,
      tags: senseChipsFor(sense, "sense").filter((chip) => chip.category !== "pos"),
      ...(uniqueSenseChips(senseChipsFor(sense, "group")).length ? { groupTags: uniqueSenseChips(senseChipsFor(sense, "group")) } : {}),
      ...(sense.sourceTags?.length ? { sourceTags: sense.sourceTags } : {}),
      glosses,
      ...(usages.length ? { usages } : {}),
      // In ONE language, unlike the glosses: a note is an aside about the word,
      // and printing the same aside twice in two languages under a meaning
      // already said twice buries the meaning. The reader's own language wins,
      // English answers when it has nothing.
      ...(notes.length ? { notes } : {}),
      ...(xrefs.length ? { xrefs } : {}),
    }];
  });
  return termCard(hit, term, senses, apiBase, entryTags.length ? { [term.id]: entryTags } : {});
}

function stackedTermDefinition(leader: LookupHit, hits: LookupHit[], languages: readonly GlossLanguage[], apiBase: string): PendingDefinition {
  const byDictionary = new Map<string, LookupHit>([[leader.term.dictionary, leader]]);
  for (const hit of hits.filter((candidate) => candidate.prefixLength === leader.prefixLength && candidate.surface === leader.surface).sort(byLadder)) {
    if (!byDictionary.has(hit.term.dictionary)) byDictionary.set(hit.term.dictionary, hit);
  }
  const definitions = [...byDictionary.values()].map((hit) => termDefinition(hit, languages, apiBase)).filter((definition) => definition.senses.length);
  const primary = definitions.find((definition) => definition.entry === leader.term.id) ?? definitions[0] ?? termDefinition(leader, languages, apiBase);
  const sourceHeadwordsByEntry = Object.assign({}, ...definitions.map((definition) => definition.sourceHeadwordsByEntry ?? {}));
  const entryTagsByEntry = Object.assign({}, ...definitions.map((definition) => definition.entryTagsByEntry ?? {}));
  return {
    ...primary,
    senses: definitions.flatMap((definition) => definition.senses),
    ...(Object.keys(entryTagsByEntry).length ? { entryTagsByEntry } : {}),
    ...(Object.keys(sourceHeadwordsByEntry).length ? { sourceHeadwordsByEntry } : {}),
  };
}

// One row per definition content in the selected source languages, in reader
// order, tagged with the language the TEXT is in.
//
// The fallback is the same walk as the web's WordCard#fallback_db_langs_after
// (the languages after this one in the stack, English last), and it now says
// what it did. Filling a Spanish row from English used to print English under
// the heading "Español · JMdict"; here the row is tagged EN. A fallback source
// is selected once, while every content row in that source remains visible.
function glossRows(sense: OfflineSense, blocks: readonly GlossLanguage[]): GlossRow[] {
  const rows: GlossRow[] = [];
  const selectedSources = new Set<GlossLanguage>();
  for (const [index, language] of blocks.entries()) {
    const fallbacks = withEnglishFallback(blocks.slice(index + 1)).filter((code) => code !== language);
    const source = [ language, ...fallbacks ].find((code) => sense.glosses[code]?.length);
    if (!source || selectedSources.has(source)) continue;
    selectedSources.add(source);
    for (const [index, text] of (sense.glosses[source] ?? []).entries()) {
      const title = sense.glossTitles?.[source]?.[index] ?? undefined;
      rows.push({ lang: source, tag: GLOSS_TAGS[source], text, ...(title ? { title } : {}) });
    }
  }
  return rows;
}

function usageRows(sense: OfflineSense, blocks: readonly GlossLanguage[]): GlossRow[] {
  const rows: GlossRow[] = [];
  for (const language of blocks) {
    for (const usage of sense.usages?.[language] ?? []) {
      rows.push({ lang: language, tag: GLOSS_TAGS[language], text: usage.text, ...(usage.title ? { title: usage.title } : {}) });
    }
  }
  if (rows.length) return rows;
  return Object.entries(sense.usages ?? {}).flatMap(([language, usages]) => {
    if (!(language in GLOSS_TAGS)) return [];
    const code = language as GlossLanguage;
    return usages.map((usage) => ({ lang: code, tag: GLOSS_TAGS[code], text: usage.text, ...(usage.title ? { title: usage.title } : {}) }));
  });
}

function noteRows(sense: OfflineSense, blocks: readonly GlossLanguage[]): string[] {
  const preferred = withEnglishFallback(blocks);
  const extra = Object.keys(sense.notes ?? {}) as GlossLanguage[];
  const source = [...preferred, ...extra].find((code) => sense.notes?.[code]?.length);
  return source ? sense.notes?.[source] ?? [] : [];
}

// The kinds JMdict actually files, and nothing else. `written_as` and
// `compound_of` exist in the schema and are not links a reader follows from a
// meaning; an unknown kind is dropped rather than guessed at, because the label
// on the row is a claim about what the link MEANS.
function crossReferences(xrefs: NonNullable<OfflineSense["xrefs"]>): SenseXref[] {
  return xrefs.filter((xref) => xref.kind === "related" || xref.kind === "antonym")
    .map((xref) => ({
      kind: xref.kind as SenseXref["kind"],
      text: xref.text,
      ...(xref.reading ? { reading: xref.reading } : {}),
      ...(xref.label ? { label: xref.label } : {}),
    }));
}

function termCard(hit: LookupHit, term: Stored<OfflineTerm>, senses: Sense[], apiBase: string, entryTagsByEntry: Record<string, SenseChip[]> = {}): PendingDefinition {
  const matched = matchingExpression(hit);
  const occurrenceReading = readingFor(term, matched?.text);
  const parserHeadword = matched?.text ?? (occurrenceReading && isUsuallyKana(term) ? occurrenceReading : term.headword);
  const headword = displayHeadword(hit, occurrenceReading);
  const reading = readingFor(term, headword);
  // A pattern is a property of the READING: its clip is literally
  // Audio::Clip.word(reading, accent): so a row filed under a sibling writing of
  // the same reading describes this form too. The row for the exact spelling wins
  // when there is one; otherwise any row for the reading we are DISPLAYING does.
  // Without that fallback every kana-led word went silent offline: the pack files
  // 松's pattern under (松, まつ), the popup leads a usually-kana hit with まつ, and
  // an exact (まつ, まつ) row exists for almost nothing. Rows for the entry's OTHER
  // readings stay excluded: あした's accent must never be shown against あす.
  const pitchRows = term.pitch ?? [];
  const exactPitch = pitchRows.filter((item) => item.text === headword && item.reading === reading);
  // One graph per accent. 温まる and 暖まる both file あったまる at [4]; they are the
  // same pattern and the same clip, so showing the row twice just draws it twice.
  const displayedPitch = (exactPitch.length ? exactPitch : pitchRows.filter((item) => item.reading === reading))
    .filter((item, index, rows) => rows.findIndex((other) => other.downstep === item.downstep) === index);
  // The other spellings, which is the question a reader asks the moment the
  // headword is not the one they just met: 開く is also 空く and 明く, and a card
  // that cannot say so sends them back to the sentence none the wiser. Search-only
  // forms are excluded because JMdict refuses to display them at all: they exist
  // so a query finds the word, not so a reader is shown them.
  const forms = term.expressions
    .filter((item) => !item.tags.some((tag) => SEARCH_ONLY_TAGS.has(tag)))
    .filter((item) => item.text !== headword && item.text !== reading)
    .map((item) => ({ text: item.text, common: item.common, rare: item.tags.some((tag) => RARE_KANJI_TAGS.has(tag)) }));

  return {
    headword,
    studyHeadword: term.headword,
    inflectionClass: matchingExpression(hit)?.inflectionClass,
    baseForm: !term.senses.some((sense) => sense.partsOfSpeech.includes("num"))
      && (matched?.script === "kana" || isUsuallyKana(term)) ? parserHeadword : term.headword,
    reading,
    occurrenceReading,
    ...(hit.candidate.reasons.length && parserHeadword !== headword ? { inflectionBase: parserHeadword } : {}),
    ...(forms.length ? { forms } : {}),
    entry: term.id,
    url: `${apiBase.replace(/\/$/, "")}/word/${encodeURIComponent(headword)}`,
    common: term.expressions.some((item) => item.common),
    jlpt: term.jlpt ? `N${term.jlpt}` : null,
    frequency: cardFrequency(term, reading),
    rankFrequency: frequencyForHit(hit),
    // `audioUrl` and `examples` are filled in by `forPopup`: the pack stores a
    // pattern rather than a link to its clip, and cites its sentences by id.
    pitch: displayedPitch.map((item) => ({ downstep: item.downstep, audioUrl: null })),
    ...(Object.keys(entryTagsByEntry).length ? { entryTagsByEntry } : {}),
    senses,
    ...(term.sourceHeadwords?.length ? { sourceHeadwordsByEntry: { [term.id]: term.sourceHeadwords } } : {}),
    examples: [],
    exampleIds: term.examples,
    sourceForm: hit.surface,
    inflection: hit.candidate.reasons,
    offline: true,
  };
}

// KANJIDIC ships pinyin, Korean and Vietnamese readings alongside the Japanese
// ones, and lists them first. Taking whatever came first showed 猫 as "mao1"
// rather than ビョウ: a Chinese reading on 96% of the pack's kanji. Only on/kun
// are Japanese; kun carries okurigana after a dot (た.べる), which is not part of
// the character's own reading.
function kanjiReading(readings: OfflineKanji["readings"]): string | null {
  return readings.on?.[0] ?? readings.kun?.[0]?.split(".")[0] ?? null;
}

function kanjiDefinition(kanji: Stored<OfflineKanji>, languages: readonly GlossLanguage[], apiBase: string): Definition {
  const order = withEnglishFallback(languages);
  // A kanji is one meaning row: KANJIDIC glosses it in one language at a time
  // and the reader's first language that has one wins, so there is nothing to
  // tag a second row with.
  const language = order.find((code) => kanji.meanings[code]?.length) ?? "eng";
  const glosses = [ { lang: language, tag: GLOSS_TAGS[language], text: (kanji.meanings[language] ?? []).join("; ") } ];
  return {
    headword: kanji.char,
    reading: kanjiReading(kanji.readings),
    // On and kun kept APART, because that distinction is most of what a learner
    // is asking a kanji card: 音 vs 訓 decides which reading a compound takes.
    // The other reading families KANJIDIC ships (pinyin, korean, vietnamese,
    // nanori) stay out: three of them are not Japanese, and nanori is names.
    kanji: {
      on: kanji.readings.on ?? [],
      kun: kanji.readings.kun ?? [],
      ...(kanji.strokes ? { strokes: kanji.strokes } : {}),
      ...(kanji.grade ? { grade: kanji.grade } : {}),
    },
    url: `${apiBase.replace(/\/$/, "")}/kanji/${encodeURIComponent(kanji.char)}`,
    common: false,
    jlpt: kanji.jlpt ? `N${kanji.jlpt}` : null,
    frequency: kanji.frequency ?? null,
    pitch: [],
    senses: [{ ref: "kanjidic#0", position: 0, dictionary: "KANJIDIC2", partsOfSpeech: [], tags: [], glosses }],
    examples: [],
    offline: true,
  };
}

function dictionaryName(slug: string): string {
  return activeStackCache?.dictionaryNames[slug] ?? ({ jmdict: "JMdict", jmnedict: "JMnedict" } as Record<string, string>)[slug] ?? slug;
}

function isKanji(text: string): boolean {
  return /[一-龯㐀-䶿]/u.test(text);
}
