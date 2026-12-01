// Third-party emote providers. Each loader returns { emoteName: EmoteInfo }.
//
// A channel that simply isn't on a provider returns {}. Network or server
// errors (and timeouts) throw, so a refresh can keep the previously loaded
// emotes instead of wiping them.
//
// Images use the 2x size everywhere: captions size emotes to the font with CSS,
// so 2x stays sharp on large captions and all providers look the same.

export type EmoteInfo = {
  url: string
  /** 7TV zero-width emote: drawn on top of the emote before it */
  zeroWidth?: boolean
};
export type EmoteMap = Record<string, EmoteInfo>;

const FETCH_TIMEOUT_MS = 10_000;

// some APIs return protocol-relative URLs ("//cdn..."), which break inside the
// app (tauri:// origin) - always use https
const absoluteUrl = (url: string) => url.startsWith("//") ? `https:${url}` : url;

// null when the channel/user isn't registered with the provider
export async function fetchJson(url: string): Promise<any | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const resp = await fetch(url, { signal: controller.signal });
    if (resp.status === 404)
      return null;
    if (!resp.ok)
      throw new Error(`${url}: HTTP ${resp.status}`);
    return await resp.json();
  } catch (error) {
    if (controller.signal.aborted)
      throw new Error(`${url}: timed out`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

//region BTTV
function ParseBTTV(list: any[] | undefined, emotes: EmoteMap = {}) {
  for (const emote of list ?? []) {
    if (emote?.code && emote?.id)
      emotes[emote.code] = { url: `https://cdn.betterttv.net/emote/${emote.id}/2x` };
  }
  return emotes;
}

export async function Load_BTTV_GLOBAL() {
  return ParseBTTV(await fetchJson('https://api.betterttv.net/3/cached/emotes/global'));
}

export async function Load_BTTV_CHANNEL(id: string) {
  const data = await fetchJson(`https://api.betterttv.net/3/cached/users/twitch/${id}`);
  return ParseBTTV(data?.sharedEmotes, ParseBTTV(data?.channelEmotes));
}
//endregion

//region FFZ
function ParseFFz(data: any) {
  const emotes: EmoteMap = {};
  for (const set of Object.values<any>(data?.sets ?? {})) {
    for (const emoticon of set?.emoticons ?? []) {
      const url = emoticon?.urls?.["2"] ?? emoticon?.urls?.["1"];
      if (emoticon?.name && url)
        emotes[emoticon.name] = { url: absoluteUrl(url) };
    }
  }
  return emotes;
}

export async function Load_FFZ_GLOBAL() {
  return ParseFFz(await fetchJson('https://api.frankerfacez.com/v1/set/global'));
}

export async function Load_FFZ_CHANNEL(id: string) {
  return ParseFFz(await fetchJson(`https://api.frankerfacez.com/v1/room/id/${id}`));
}
//endregion

//region 7tv
// pick a specific file instead of relying on the order of the files list
const SEVENTV_FILE_PREFERENCE = ["2x.webp", "1x.webp", "2x.gif", "1x.gif"];
// zero-width: set on the emote itself (recommended) or on its entry in the set
const SEVENTV_EMOTE_ZERO_WIDTH = 1 << 8;
const SEVENTV_ACTIVE_ZERO_WIDTH = 1 << 0;

/** Parses 7TV "active emotes" (an emote set's entries). */
export function Parse7TV(list: any[] | undefined) {
  const emotes: EmoteMap = {};
  for (const emote of list ?? []) {
    const host = emote?.data?.host;
    const files: { name: string }[] = host?.files ?? [];
    const file = SEVENTV_FILE_PREFERENCE.map(n => files.find(f => f.name === n)).find(Boolean) ?? files[0];
    if (!emote?.name || !host?.url || !file)
      continue;
    const zeroWidth = !!((emote.flags ?? 0) & SEVENTV_ACTIVE_ZERO_WIDTH) || !!((emote.data?.flags ?? 0) & SEVENTV_EMOTE_ZERO_WIDTH);
    emotes[emote.name] = zeroWidth
      ? { url: absoluteUrl(`${host.url}/${file.name}`), zeroWidth }
      : { url: absoluteUrl(`${host.url}/${file.name}`) };
  }
  return emotes;
}

export type SevenTVChannel = {
  emotes: EmoteMap
  /** the channel's active emote set and 7TV user, for live updates */
  setId?: string
  userId?: string
};

export async function Load_7TV_CHANNEL(id: string): Promise<SevenTVChannel> {
  const data = await fetchJson(`https://7tv.io/v3/users/twitch/${id}`);
  return {
    emotes: Parse7TV(data?.emote_set?.emotes),
    setId: data?.emote_set?.id ?? data?.emote_set_id ?? undefined,
    userId: data?.user?.id ?? undefined,
  };
}

export async function Load_7TV_GLOBAL() {
  const data = await fetchJson(`https://7tv.io/v3/emote-sets/global`);
  return Parse7TV(data?.emotes);
}
//endregion
