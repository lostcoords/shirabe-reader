export type {
  Definition, DeckMembership, Example, GlossRow, IntervalPreviews, KanjiDetail,
  PitchPattern, Sense, SenseChip, SenseScope, SenseXref, SourceHeadword, SourceTag, StudyDetails,
  WordForm, WordState,
} from "@shirabe-org/card/word-card";

import type { WordState } from "@shirabe-org/card/word-card/index";

export type ParsedToken = {
  start: number;
  length: number;
  surface: string;
  reading: string | null; // this occurrence's reading, as Shirabe gave it, or null
  lemma: string; // dictionary form: what we look up / save
  entry?: string; // the pack handle ("jmdict:1579110") of the entry Shirabe opened for this word
  inflection?: string[];
  inflectionBase?: string;
  components?: Array<{ surface: string; start: number; end: number; lemma?: string; reading?: string; pos?: string[] }>;
  pos: string; // short POS label: "noun", "verb", "prt", …
  kind?: string;
  content: boolean; // true for meaning-bearing words (not particles/punctuation)
  state: WordState;
  frequency?: number | null; // corpus rank, used for local i+1 filtering
};

// One pitch-accent pattern: the downstep (0 = heiban), a type name, and the
// pre-generated clip to play (null when we have no audio for it).

// A word's study state is the server's for a lemma and a reading: 方 read かた
// and 方 read ほう are two words. Without a reading it is the lemma's.
export const studyKey = (lemma: string, reading?: string | null): string => (reading ? `${lemma}\u0000${reading}` : lemma);
