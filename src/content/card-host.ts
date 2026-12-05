import { loadConfig, pricingUrl } from "../common/config.js";
import { sendDictionary } from "../common/dictionary-port.js";
import { send } from "../common/messages.js";
import type { StudyDetails } from "../common/types.js";
import type { WordCardHost } from "@shirabe-org/card/word-card";
import type { LookupResult } from "@shirabe-org/card/word-card/host";
import { applyStudyDetails, captureFor, deckNamesFor, ignore, markKnown, save, setScanOrigin, studyUrlForWord, unignore, unmarkKnown } from "./actions.js";
import { renderCardForm } from "./card-form.js";
import { refreshMetrics } from "./metrics-reporter.js";
import { toast } from "./toast.js";
import { reportEvent } from "../common/client-reporter.js";

// PostHog properties are scalars; the card sends numbers too, and a number that
// arrives as a string is a property nobody can average.
const stringify = (detail?: Record<string, string | number | boolean>): Record<string, string> =>
  Object.fromEntries(Object.entries(detail ?? {}).map(([key, value]) => [key, String(value)]));

async function unavailable(query: string, message: string, entry?: string): Promise<LookupResult> {
  const config = await loadConfig();
  const url = new URL(`/en/${entry ? "word" : "search"}/${encodeURIComponent(query)}`, config.apiBase);
  if (entry) url.searchParams.set("entry", entry);
  return { status: "unavailable", message, action: { label: `Search online: ${query}`, url: url.href } };
}

// ── The extension's implementation ───────────────────────────────────────────
// Everything below is what makes this extension a host: a local pack behind a
// worker, an account, and a page underneath with its own metrics and toasts. A
// web host implements the same type with `fetch` and none of this.

// A word the page was marked with carries Shirabe's cut, dictionary form and,
// when Shirabe named one, the entry the website opens; anything else (a hover, a
// kanji, a cross-reference) is looked up as text.
async function lookupText(query: string, kind: "word" | "kanji", word?: { surface: string; reading?: string; entry?: string }): Promise<LookupResult> {
  const res = word
    ? await send({ type: "lookupWord", surface: word.surface, lemma: query,
      ...(word.reading ? { reading: word.reading } : {}), ...(word.entry ? { entry: word.entry } : {}) })
    : await send({ type: "lookup", query, kind });
  if (!res.ok && res.code === "OFFLINE_LOOKUP_UNAVAILABLE") return unavailable(query, res.error);
  if (!res.ok) return { status: "failed", message: res.error };
  // The pack is still arriving. The card is told to wait and told what to say;
  // it is never told that a pack is the reason.
  if (res.dictionaryInstalling) return { status: "pending", message: "Preparing the offline dictionary…" };
  return { status: "found", definition: res.definition, ...(res.type === "lookupWord" ? { alternatives: res.alternatives } : {}) };
}

export const extensionHost: WordCardHost = {
  lookup: (query, kind, context) => lookupText(query, kind === "kanji" ? "kanji" : "word",
    kind === "word" && context?.surface ? { surface: context.surface, reading: context.reading } : undefined),

  // The entry Shirabe named for a marked word leads that word's card, with its
  // other words beside it; anything else is a word the reader picked from a
  // card's alternatives, opened by its handle alone.
  async lookupEntry(entry, surface, word) {
    if (word?.dataset.entry === entry && word.dataset.lemma) {
      return lookupText(word.dataset.lemma, "word", { surface, entry, reading: word.dataset.reading });
    }
    const res = await send({ type: "lookupEntry", entry, surface });
    if (!res.ok && res.code === "OFFLINE_LOOKUP_UNAVAILABLE") return unavailable(surface, res.error, entry);
    return res.ok ? { status: "found", definition: res.definition } : { status: "failed", message: res.error };
  },

  study: {
    // The worker keeps two caches: a state per lemma, and details only for the
    // words that have a card. The card wants one answer per word, so a lemma we
    // know a state for but hold no card details on becomes a detail that says
    // exactly that.
    async states(lemmas) {
      const res = await send({ type: "states", lemmas });
      if (!res.ok) return null;
      const merged: Record<string, StudyDetails> = { ...res.details };
      for (const [lemma, state] of Object.entries(res.states)) {
        merged[lemma] ??= { state, decks: [] };
      }
      return merged;
    },
    urlForWord: (word) => studyUrlForWord(word),
    apply: (word, details) => applyStudyDetails(word, details),
    deckNames: (word) => deckNamesFor(word),
    save: (word, senseRefs) => save(word, senseRefs),
    markKnown: (word) => markKnown(word),
    unmarkKnown: (word) => unmarkKnown(word),
    ignore: (word) => ignore(word),
    unignore: (word) => unignore(word),

    // The screenshot, the decks and the account are all extension business, so
    // the whole form is built here and handed the card's own container.
    async renderSaveForm(container, word, definition, done) {
      // The card only opens this from a rendered definition, and the form has
      // nothing to fill in without one.
      if (!definition) return done.onCancel();
      const capture = await captureFor(word);
      const config = await loadConfig();
      await renderCardForm(container, {
        word, definition, capture,
        preferredDeckId: config.preferredDeckId ?? undefined,
        onCancel: done.onCancel,
        onSaved: done.onSaved,
      });
    },
  },

  audio: {
    async clip(url) {
      const res = await send({ type: "audioClip", url });
      if (res.ok) return { dataUrl: res.dataUrl };
      // A 404 means this word has no processed clip yet (or the installed pack
      // is stale); anything else is a real fetch failure.
      const missing = res.status === 404 || res.status === 403;
      return { error: missing ? "No pronunciation audio for this word yet." : "Couldn't load pronunciation audio." };
    },
  },

  // One install for the whole page, however many cards ask: the promise is
  // shared, the progress is reported to whichever card is asking now.
  async resolvePending(onProgress) {
    await installOnce();
    while (true) {
      await new Promise((resolve) => window.setTimeout(resolve, 1_000));
      const response = await sendDictionary({ type: "dictionaryStatus" });
      if (!response.ok) return;
      if (response.dictionary.error) throw new Error(response.dictionary.error);
      if (response.dictionary.installed) return;
      const progress = response.dictionary.progress > 0 ? ` · ${Math.round(response.dictionary.progress * 100)}%` : "";
      onProgress(`${response.dictionary.stage ?? "Preparing the offline dictionary"}${progress}`);
    }
  },

  async connectAccount() {
    const res = await send({ type: "connect" });
    if (!res.ok) throw new Error(res.error);
  },
  rememberOrigin: (word, origin) => setScanOrigin(word, origin),
  // The card's own events, into the same stream as everything else this
  // extension reports. The card never posts anywhere itself: it is a library,
  // and the host decides where its events go.
  report: (event, detail) => reportEvent(event, stringify(detail)),
  notify: (message, ok) => toast(message, ok),
  onStudyChanged: () => void refreshMetrics(),
  async pricingUrl(source) {
    const config = await loadConfig();
    return pricingUrl(config.apiBase, source);
  },
};

let installPromise: Promise<void> | null = null;
function installOnce(): Promise<void> {
  if (installPromise) return installPromise;
  installPromise = sendDictionary({ type: "installDictionary" })
    .then((response) => {
      if (!response.ok) throw new Error(response.error);
    })
    .finally(() => {
      installPromise = null;
    });
  return installPromise;
}
