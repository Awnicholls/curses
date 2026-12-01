import type { ApiClient, HelixEmote } from "@twurple/api";
import { proxy } from "valtio";
import { subscribeKey } from "valtio/utils";
import { COMMON_WORDS } from "./common_words";
import {
  EmoteInfo,
  EmoteMap,
  Load_7TV_CHANNEL,
  Load_7TV_GLOBAL,
  Load_BTTV_CHANNEL,
  Load_BTTV_GLOBAL,
  Load_FFZ_CHANNEL,
  Load_FFZ_GLOBAL,
  Parse7TV,
} from "./emote_loaders";
import { SevenTVEvents } from "./seventv_events";

// Priority order: later wins on name clashes (globals first, then the channel's own).
const SOURCE_ORDER = [
  "twitchGlobal", "ffzGlobal", "bttvGlobal", "stvGlobal",
  "ffzChannel", "bttvChannel", "stvChannel", "twitchChannel",
] as const;
export type EmoteSource = typeof SOURCE_ORDER[number];

const RETRY_DELAYS_MS = [15_000, 30_000, 60_000, 2 * 60_000, 5 * 60_000];
const CACHE_PREFIX = "curses.emotes.v1.";
const MAX_PHRASE_WORDS = 3;     // spoken emotes can be up to three words ("pepe laugh")
const MIN_JOINED_LENGTH = 4;    // "o k" must not become an "OK" emote

const DIGIT_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

const emptySources = () => Object.fromEntries(SOURCE_ORDER.map(s => [s, {}])) as Record<EmoteSource, EmoteMap>;

type Match = { info: EmoteInfo, words: number };

class TwitchEmotesApi {
  constructor() {
    subscribeKey(window.ApiServer.state.services.twitch.data, "emotesReplacements", () => this.updateReplacementsCache());
  }

  /** name -> image url, for the settings UI */
  dictionary: Record<string, string> = {};

  /** per-provider load status, for the settings UI */
  status = proxy<Record<EmoteSource, { count: number, error: string }>>(
    Object.fromEntries(SOURCE_ORDER.map(s => [s, { count: 0, error: "" }])) as any
  );

  // lookup tables, rebuilt when emotes change
  #exact = new Map<string, EmoteInfo>();     // exact name
  #lower = new Map<string, EmoteInfo>();     // lower-case name
  #joined = new Map<string, EmoteInfo>();    // lower-case letters/digits only ("pogchamp", "fivehead")
  #aliases = new Map<string, string>();      // spoken phrase (lower case) -> emote name

  #sources: Record<EmoteSource, EmoteMap> = emptySources();
  #channelId = "";
  #apiClient?: ApiClient;
  #loading?: Promise<number>;
  #retryTimer?: number;
  #retryAttempt = 0;
  #stv = { setId: "", userId: "" };
  #stvEvents = new SevenTVEvents((type, body) => this.#on7TVEvent(type, body));
  #stvReloadTimer?: number;

  get #settings() {
    return window.ApiServer.state.services.twitch.data;
  }

  updateReplacementsCache() {
    // aliases are matched against spoken text, so case and punctuation don't matter
    this.#aliases = new Map(
      Object.entries(this.#settings.emotesReplacements)
        .map(([phrase, name]) => [normalizePhrase(phrase), name.trim()] as const)
        .filter(([phrase, name]) => phrase && name)
    );
  }

  // --- matching ------------------------------------------------------------

  // Returns { [character index of word start]: emote html value } for words that
  // are emotes. Only whole words are matched. A value of "" means the word is
  // part of the emote before it (multi-word spoken emote, or a zero-width emote
  // drawn on top) and isn't shown; several urls separated by spaces are drawn
  // stacked (zero-width emotes).
  scanForEmotes(sentence: string): Record<number, string> {
    const settings = this.#settings;
    if (!sentence || !settings.emotesEnableReplacements || !this.#exact.size) return {};
    const spoken = settings.emotesSpoken;
    const caseInsensitive = !settings.emotesCaseSensitive || spoken;

    // must split exactly like the caption renderer so indexes line up
    const words = sentence.split(" ");
    const starts: number[] = [];
    let cursor = 0;
    for (const word of words) {
      starts.push(cursor);
      cursor += word.length + 1;
    }
    const stripped = words.map(stripPunctuation);
    const lower = stripped.map(w => w.toLowerCase());

    const emotes: Record<number, string> = {};
    let base = -1; // index of the emote a zero-width emote would sit on
    for (let i = 0; i < words.length;) {
      const match = words[i] ? this.#matchAt(i, words, stripped, lower, spoken, caseInsensitive) : undefined;
      if (!match) {
        if (words[i]) base = -1;
        i++;
        continue;
      }
      if (match.info.zeroWidth && base >= 0) {
        emotes[starts[base]] += ` ${match.info.url}`;
        emotes[starts[i]] = "";
      } else {
        emotes[starts[i]] = match.info.url;
        base = i;
      }
      for (let k = 1; k < match.words; k++)
        emotes[starts[i + k]] = "";
      i += match.words;
    }
    return emotes;
  }

  #matchAt(i: number, words: string[], stripped: string[], lower: string[], spoken: boolean, caseInsensitive: boolean): Match | undefined {
    const span = (n: number) => i + n <= words.length && lower.slice(i, i + n).every(Boolean);

    // 1. the streamer's own aliases ("pog champ" -> PogChamp), longest first
    for (let n = Math.min(MAX_PHRASE_WORDS, words.length - i); n >= 1; n--) {
      if (!span(n)) continue;
      const name = this.#aliases.get(lower.slice(i, i + n).join(" "));
      const info = name !== undefined ? (this.#exact.get(name) ?? this.#lower.get(name.toLowerCase())) : undefined;
      if (info) return { info, words: n };
    }

    // 2. emote names said as several words: "pog champ", "kek w", "five head"
    if (spoken) {
      for (let n = Math.min(MAX_PHRASE_WORDS, words.length - i); n >= 2; n--) {
        if (!span(n)) continue;
        const joined = lower.slice(i, i + n).join("").replace(/[^\p{L}\p{N}]/gu, "");
        if (joined.length < MIN_JOINED_LENGTH) continue;
        const info = this.#joined.get(joined);
        if (info) return { info, words: n };
      }
    }

    // 3. exact name: as written (keeps ":)" and "<3"), then without punctuation
    const exact = this.#exact.get(words[i]) ?? this.#exact.get(stripped[i]);
    if (exact) return { info: exact, words: 1 };

    // 4. any capitalisation, except everyday words (see common_words.ts)
    if (caseInsensitive && lower[i] && !COMMON_WORDS.has(lower[i])) {
      const info = this.#lower.get(lower[i]);
      if (info) return { info, words: 1 };
    }
    return undefined;
  }

  #rebuild() {
    const merged: EmoteMap = {};
    for (const source of SOURCE_ORDER)
      Object.assign(merged, this.#sources[source]);

    this.#exact = new Map(Object.entries(merged));
    this.#lower = new Map();
    this.#joined = new Map();
    for (const [name, info] of Object.entries(merged)) {
      this.#lower.set(name.toLowerCase(), info);
      const joined = name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
      if (joined.length >= MIN_JOINED_LENGTH) {
        this.#joined.set(joined, info);
        // "5Head" can be said "five head"
        if (/\d/.test(joined))
          this.#joined.set(joined.replace(/\d/g, d => DIGIT_WORDS[+d]), info);
      }
    }
    this.dictionary = Object.fromEntries(Object.entries(merged).map(([k, v]) => [k, v.url]));
    for (const source of SOURCE_ORDER)
      this.status[source].count = Object.keys(this.#sources[source]).length;
  }

  // --- loading -------------------------------------------------------------

  /** Loads (or reloads) every emote set. Returns the number of emotes. */
  loadEmotes(id: string, apiClient: ApiClient, only?: readonly EmoteSource[]): Promise<number> {
    this.updateReplacementsCache();
    if (!id || !apiClient)
      return Promise.resolve(0);
    // a refresh while one is already running just waits for that one
    if (this.#loading)
      return this.#loading;
    this.#apiClient = apiClient;

    if (id !== this.#channelId) {
      this.#channelId = id;
      this.#retryAttempt = 0;
      // show the last known emotes straight away, then refresh them
      this.#sources = this.#readCache(id) ?? emptySources();
      this.#rebuild();
    }
    if (!only)
      clearTimeout(this.#retryTimer);

    const twitch = (list: Promise<HelixEmote[]>) =>
      list.then(emotes => Object.fromEntries(emotes.map(e => [e.name, { url: e.getImageUrl(2) }])) as EmoteMap);

    const loaders: Record<EmoteSource, () => Promise<EmoteMap>> = {
      twitchGlobal: () => twitch(apiClient.chat.getGlobalEmotes()),
      ffzGlobal: () => Load_FFZ_GLOBAL(),
      bttvGlobal: () => Load_BTTV_GLOBAL(),
      stvGlobal: () => Load_7TV_GLOBAL(),
      ffzChannel: () => Load_FFZ_CHANNEL(id),
      bttvChannel: () => Load_BTTV_CHANNEL(id),
      stvChannel: async () => {
        const channel = await Load_7TV_CHANNEL(id);
        this.#stv = { setId: channel.setId ?? "", userId: channel.userId ?? "" };
        return channel.emotes;
      },
      twitchChannel: () => twitch(apiClient.chat.getChannelEmotes(id)),
    };

    const failed: EmoteSource[] = [];
    // fetch in parallel; one provider failing must not stop the rest
    this.#loading = Promise.allSettled(
      (only ?? SOURCE_ORDER).map(async source => {
        try {
          const emotes = await loaders[source]();
          if (this.#channelId !== id) return;
          this.#sources[source] = emotes;
          this.status[source].error = "";
        } catch (error) {
          failed.push(source);
          this.status[source].error = String((error as Error)?.message ?? error);
          console.warn(`[Emotes] ${source} failed to load, keeping previous emotes`, error);
        }
      })
    ).then(() => {
      // ignore results for a channel we've since logged out of / switched from
      if (this.#channelId !== id)
        return 0;
      this.#rebuild();
      this.#writeCache(id);
      this.#stvEvents.watch(this.#stv.setId, this.#stv.userId);
      this.#scheduleRetry(failed);
      return Object.keys(this.dictionary).length;
    }).finally(() => {
      this.#loading = undefined;
    });
    return this.#loading;
  }

  // providers that failed are retried soon (with backoff) instead of waiting
  // for the next full refresh
  #scheduleRetry(failed: EmoteSource[]) {
    clearTimeout(this.#retryTimer);
    if (!failed.length) {
      this.#retryAttempt = 0;
      return;
    }
    const delay = RETRY_DELAYS_MS[Math.min(this.#retryAttempt, RETRY_DELAYS_MS.length - 1)];
    this.#retryAttempt++;
    const id = this.#channelId;
    this.#retryTimer = setTimeout(() => {
      if (this.#channelId === id && this.#apiClient)
        this.loadEmotes(id, this.#apiClient, failed);
    }, delay) as unknown as number;
  }

  // --- 7TV live updates ----------------------------------------------------

  #on7TVEvent(type: string, body: any) {
    if (type === "emote_set.update" && body?.id && body.id === this.#stv.setId) {
      const set: EmoteMap = { ...this.#sources.stvChannel };
      let understood = true;
      const remove = (value: any) => {
        if (value?.name) delete set[value.name];
        else understood = false;
      };
      const add = (value: any) => {
        const parsed = Parse7TV([value]);
        if (Object.keys(parsed).length) Object.assign(set, parsed);
        else understood = false;
      };
      for (const change of body.pulled ?? []) if (change?.key === "emotes") remove(change.old_value);
      for (const change of body.updated ?? []) if (change?.key === "emotes") { remove(change.old_value); add(change.value); }
      for (const change of body.pushed ?? []) if (change?.key === "emotes") add(change.value);
      if (!understood)
        return this.#reload7TV();
      this.#sources.stvChannel = set;
      this.#rebuild();
      this.#writeCache(this.#channelId);
    } else if (type === "user.update") {
      // e.g. the channel switched to another emote set
      this.#reload7TV();
    }
  }

  #reload7TV() {
    clearTimeout(this.#stvReloadTimer);
    // give 7TV's API a moment to reflect the change
    this.#stvReloadTimer = setTimeout(() => {
      if (this.#channelId && this.#apiClient)
        this.loadEmotes(this.#channelId, this.#apiClient, ["stvChannel"]);
    }, 3000) as unknown as number;
  }

  // --- cache ---------------------------------------------------------------

  #readCache(id: string): Record<EmoteSource, EmoteMap> | undefined {
    try {
      const raw = localStorage.getItem(CACHE_PREFIX + id);
      if (!raw) return undefined;
      const data = JSON.parse(raw);
      return Object.fromEntries(SOURCE_ORDER.map(s => [s, typeof data?.[s] === "object" && data[s] ? data[s] : {}])) as Record<EmoteSource, EmoteMap>;
    } catch {
      return undefined;
    }
  }

  #writeCache(id: string) {
    try {
      localStorage.setItem(CACHE_PREFIX + id, JSON.stringify(this.#sources));
    } catch {
      // storage full or unavailable - the cache is only a convenience
    }
  }

  dispose() {
    clearTimeout(this.#retryTimer);
    clearTimeout(this.#stvReloadTimer);
    this.#stvEvents.close();
    this.#sources = emptySources();
    this.#channelId = "";
    this.#apiClient = undefined;
    this.#stv = { setId: "", userId: "" };
    this.#rebuild();
    for (const source of SOURCE_ORDER)
      this.status[source].error = "";
  }
}

export default TwitchEmotesApi;

// remove punctuation from the start and end of a word (Unicode aware, so
// accented letters and other scripts are kept)
function stripPunctuation(word: string) {
  return word.replace(/^[^\p{L}\p{N}_]+|[^\p{L}\p{N}_]+$/gu, "");
}

function normalizePhrase(phrase: string) {
  return phrase.split(/\s+/).map(stripPunctuation).filter(Boolean).join(" ").toLowerCase();
}
