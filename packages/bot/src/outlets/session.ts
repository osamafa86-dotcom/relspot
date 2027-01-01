import type { KitNotice, Lack } from "./answer.ts";
import type { OutletProfile } from "./profile.ts";
import type { OutletAnswer } from "./schemas.ts";

/** A file an admin gave for an identity, or one the outlet had before. */
export interface SessionFile {
  /** What a model and the profile call it by: f1, f2, … for what was sent, k1, … for what was there. */
  id: string;
  kind: "picture" | "font";
  /** Under which name it lies in the session's input. */
  file: string;
  /** What its sender called it. */
  name: string | null;
  /** What they wrote with it. */
  caption?: string;
  /** It was sent as a photo, which Telegram compresses. */
  compressed: boolean;
  /** Telegram's name for it. */
  fileId?: string;
  messageId?: number;
  /** The number its bytes are kept under, for a file the outlet had before. */
  sha?: string;
}

/** Something an admin wrote, or a document of theirs that is still to be read. */
export type SessionWords = { text: string } | { fileId: string; name: string; messageId: number };

/** An identity as it was shown for approval. */
export interface ShownIdentity {
  profile: OutletProfile;
  /** What the typefaces are called, by file. */
  families: Record<string, string>;
  notices: KitNotice[];
  lacks: Lack[];
}

/** What an admin is gathering for a page that is not there yet, or for a change to one. */
export interface OutletSession {
  /** The page that is changed. Null for a new one. */
  outletId: number | null;
  files: SessionFile[];
  words: SessionWords[];
  /** How many of the words and of the files the answer below follows. */
  asked: { words: number; files: number };
  /** What the model answered last, and the identity it was given to change. */
  raw: OutletAnswer | null;
  base: OutletAnswer | null;
  /** The identity as it stands, put right: what the next change starts from. */
  present: OutletAnswer | null;
  shown: ShownIdentity | null;
  state: "gathering" | "preparing" | "shown";
  /** The admin asked for a sample: what comes from here on is worked in without being asked again. */
  wanted: boolean;
  /** Something came that nothing was answered to yet. */
  unanswered: boolean;
  /** Counts what changed: a button of an older card carries an older number. */
  rev: number;
  /** The message that carries the session's buttons. `stays`: it goes on saying something without them. */
  card: { id: number; stays: boolean } | null;
  /** When the admin last did something with it. */
  updatedAt: number;
  /** The admin put it aside: nothing is for it until they take it up again. */
  aside?: boolean;
}

export const newSession = (now: number): OutletSession => ({
  outletId: null,
  files: [],
  words: [],
  asked: { words: 0, files: 0 },
  raw: null,
  base: null,
  present: null,
  shown: null,
  state: "gathering",
  wanted: false,
  unanswered: false,
  rev: 0,
  card: null,
  updatedAt: now,
});
