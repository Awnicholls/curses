import { zSafe, zStringNumber } from "@/utils";
import { z } from "zod";

export enum STT_Backends {
  native = "native",
  browser = "browser",
  azure = "azure",
  deepgram = "deepgram",
  speechly = "speechly",
  whisper = "whisper",
}

export const zodSTT_Backends = z.nativeEnum(STT_Backends);

export const Service_STT_Schema = z.object({
  backend: zSafe(zodSTT_Backends, STT_Backends.native),
  autoStart: zSafe(z.coerce.boolean(), false),
  uwu: zSafe(z.coerce.boolean(), false),
  stopWithStream: zSafe(z.coerce.boolean(), false),
  replaceWords: zSafe(z.record(z.coerce.string(), z.coerce.string()), {}),
  replaceWordsIgnoreCase: zSafe(z.coerce.boolean(), false),
  replaceWordsPreserveCase: zSafe(z.coerce.boolean(), false),
  native: z.object({
    language_group: zSafe(z.coerce.string(), ""),
    language: zSafe(z.coerce.string(), ""),
  }).default({}),
  azure: z.object({
    device: zSafe(z.coerce.string(), "default"),
    language_group: zSafe(z.coerce.string(), ""),
    language: zSafe(z.coerce.string(), ""),
    secondary_language_group: zSafe(z.coerce.string(), ""),
    secondary_language: zSafe(z.coerce.string(), ""),
    use_secondary_language: zSafe(z.coerce.boolean(), true),
    key: zSafe(z.coerce.string(), ""),
    location: zSafe(z.coerce.string(), ""),
    profanity: zSafe(z.coerce.string(), "masked"),
    silenceTimeout: zSafe(zStringNumber(), "20"),
    interim: zSafe(z.coerce.boolean(), true),
  }).default({}),
  speechly: z.object({
    device: zSafe(z.coerce.string(), ""),
    key: zSafe(z.coerce.string(), ""),
  }).default({}),
  deepgram: z.object({
    device: zSafe(z.coerce.string(), "default"),
    language_group: zSafe(z.coerce.string(), ""),
    language: zSafe(z.coerce.string(), ""),
    tier: zSafe(z.coerce.string(), ""),
    key: zSafe(z.coerce.string(), ""),
    punctuate: zSafe(z.coerce.boolean(), true),
    profanity: zSafe(z.coerce.boolean(), true),
    interim: zSafe(z.coerce.boolean(), true),
  }).default({}),
  whisper: z.object({
    device: zSafe(z.coerce.string(), "default"),
    // must match MODELS in src-tauri/src/services/whisper/mod.rs
    model: zSafe(z.enum([
      "tiny.en-q8_0", "tiny.en",
      "base.en-q5_1", "base.en-q8_0", "base.en",
      "small.en-q5_1", "small.en-q8_0", "small.en",
    ]), "base.en-q8_0"),
    prompt: zSafe(z.coerce.string(), ""),
    pause: zSafe(zStringNumber(), "600"),
    // how much CPU the final text may use: fast | balanced | accurate
    quality: zSafe(z.enum(["fast", "balanced", "accurate"]), "balanced"),
    // CPU threads for whisper, "0" = automatic (at most 4)
    threads: zSafe(zStringNumber(), "0"),
    // live text while speaking (off = final text only, least CPU)
    interim: zSafe(z.coerce.boolean(), true),
    // check phrases with Silero VAD so noise doesn't become captions
    vad: zSafe(z.coerce.boolean(), true),
    // browser microphone processing
    noiseSuppression: zSafe(z.coerce.boolean(), true),
    autoGain: zSafe(z.coerce.boolean(), false),
    echoCancellation: zSafe(z.coerce.boolean(), false),
  }).default({})
}).default({});

export type STT_State = z.infer<typeof Service_STT_Schema>;
