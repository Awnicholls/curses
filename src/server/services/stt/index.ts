import { IServiceInterface, ServiceNetworkState, TextEvent, TextEventSource, TextEventType } from "@/types";
import { WordReplacementsCache, buildWordReplacementsCache } from "@/utils";
import { toast } from "react-toastify";
import { proxy } from "valtio";
import { subscribeKey } from "valtio/utils";
import { STT_Backends } from "./schema";
import { STT_AzureService } from "./services/azure";
import { STT_DeepgramService } from "./services/deepgram";
import { STT_NativeService } from "./services/native";
import { STT_SpeechlyService } from "./services/speechly";
import { STT_WhisperService } from "./services/whisper";
import {invoke} from "@tauri-apps/api/core";
import { createLogger } from "@/utils/logger";

const log = createLogger("stt");
import {
  ISTTReceiver,
  ISTTServiceConstructor,
  ISpeechRecognitionService,
  SttMuteState
} from "./types";

const backends: {
  [k in STT_Backends]?: ISTTServiceConstructor;
} = {
  [STT_Backends.native]: STT_NativeService,
  [STT_Backends.browser]: undefined,
  [STT_Backends.azure]: STT_AzureService,
  [STT_Backends.deepgram]: STT_DeepgramService,
  [STT_Backends.speechly]: STT_SpeechlyService,
  [STT_Backends.whisper]: STT_WhisperService
};

// waits between automatic restarts after an unexpected stop
const RESTART_DELAYS_MS = [1000, 2000, 5000, 10_000, 30_000];

class Service_STT implements IServiceInterface, ISTTReceiver {
  #serviceInstance?: ISpeechRecognitionService;
  #lastMessageState = {
    value: "",
    isInterim: false
  }

  #_wordReplacementsCache!: WordReplacementsCache;

  updateLastMessage(value: string, isInterim: boolean) {
    this.#lastMessageState = {value, isInterim};
  }

  serviceState = proxy({
    status: ServiceNetworkState.disconnected,
    error: "",
    muted: SttMuteState.unmuted
  });

  isMuted() {
    return this.serviceState.muted === SttMuteState.muted || this.serviceState.muted === SttMuteState.pendingUnmute;
  }

  get data() {
    return window.ApiServer.state.services.stt.data;
  }

  // --- supervisor: restart backends that stop unexpectedly ----------------
  #wantRunning = false;      // the user asked for speech-to-text to run
  #restartTimer?: number;
  #restartAttempt = 0;
  #connectedAt = 0;
  #reconnectToast?: string | number;

  stop(): void {
    this.#wantRunning = false;
    this.#cancelRestart();
    this.#stopInstance();
    this.tryCancelSentence();
    this.#setStatus(ServiceNetworkState.disconnected);
  }

  #stopInstance() {
    const instance = this.#serviceInstance;
    this.#serviceInstance = undefined;
    try {
      instance?.stop();
      instance?.dispose();
    } catch (error) {
      console.warn("[STT] stop failed", error);
    }
  }

  #cancelRestart() {
    clearTimeout(this.#restartTimer);
    this.#restartTimer = undefined;
  }

  toggleMute() {
    if (this.serviceState.muted === SttMuteState.unmuted) {
      // cancel mid sentence and notify user
      this.tryCancelSentence();
      this.serviceState.muted = SttMuteState.muted;
    }
    else if (this.serviceState.muted === SttMuteState.muted){
      // set pending if unmuting during interim results
      if (this.#lastMessageState.isInterim) {
        this.serviceState.muted = SttMuteState.pendingUnmute;
      }
      else {
        this.serviceState.muted = SttMuteState.unmuted;
      }
    }
    else 
      this.serviceState.muted = SttMuteState.unmuted;
  }

  triggerPendingUnmute() {
    // apply unmute if pending
    if (this.serviceState.muted === SttMuteState.pendingUnmute) {
      this.serviceState.muted = SttMuteState.unmuted;
    }
  }

  updateReplacementsCache() {
    this.#_wordReplacementsCache = buildWordReplacementsCache(this.data.replaceWords, this.data.replaceWordsIgnoreCase);
  }

  runReplacements(value: string) {
    if (this.#_wordReplacementsCache.isEmpty)
      return value;
    return value.replace(this.#_wordReplacementsCache.regexp, v => {
      if (this.data.replaceWordsIgnoreCase) {
        let _v = v.toLowerCase();
        if (this.data.replaceWordsPreserveCase) {
          const isUppercase = v[0] === v[0].toUpperCase();
          let replacement = this.#_wordReplacementsCache.map[_v];
          
          const vCase = isUppercase ? replacement[0].toUpperCase() : replacement[0].toLowerCase();
          replacement = vCase + replacement.slice(1);
          return replacement;
        }
        else {
          return this.#_wordReplacementsCache.map[_v];
        }
      }

      let _v = this.data.replaceWordsIgnoreCase ? v.toLowerCase() : v;
      return this.#_wordReplacementsCache.map[_v];
    });
  }

  async init() {
    this.updateReplacementsCache();
    subscribeKey(this.data, "replaceWords", () => this.updateReplacementsCache());
    subscribeKey(this.data, "replaceWordsIgnoreCase", () => this.updateReplacementsCache());

    window.ApiShared.pubsub.subscribe("stream.on_ended", () => {
      if (this.data.stopWithStream && this.serviceState.status === ServiceNetworkState.connected) {
        this.stop();
      }
    });
    
    // native is bugged
    if (this.data.autoStart && this.data.backend !== STT_Backends.native)
      this.start();
  }

  tryCancelSentence() {
    if (this.#lastMessageState.isInterim) {
      this.#sendFinal("[...]");
      this.updateLastMessage("", false);
    }
  }

  processExternalMessage(event: Partial<TextEvent>) {
    if (!("type" in event) || !event.value)
      return;
    if (event.type === TextEventType.final)
      this.#sendFinal(event.value);
    else
      this.#sendInterim(event.value);
  }

  async #sendFinal(sentence: string) {
    let value = sentence;
    if (this.data.uwu) {
      value = await invoke<string>("plugin:uwu|translate", {value: sentence});
    }

    value = this.runReplacements(value);
    !this.isMuted() &&
    window.ApiShared.pubsub.publishText(TextEventSource.stt, {
      value,
      type: TextEventType.final,
    });

    this.updateLastMessage(value, false);

    // apply unmute if pending
    this.triggerPendingUnmute();
  }

  async #sendInterim(sentence: string) {
    let value = sentence;
    if (this.data.uwu) {
      value = await invoke<string>("plugin:uwu|translate", {value: sentence});
    }
    value = this.runReplacements(value);
    !this.isMuted() &&
    window.ApiShared.pubsub.publishText(TextEventSource.stt, {
      value,
      type: TextEventType.interim,
    });
    // an empty interim just clears live text - nothing to cancel later
    this.updateLastMessage(value, value !== "");
  }

  #setStatus(value: ServiceNetworkState) {
    this.serviceState.status = value;
  }

  onStart(): void {
    log.info(`${this.data.backend} started`);
    this.#setStatus(ServiceNetworkState.connected);
    this.#connectedAt = Date.now();
    this.serviceState.error = "";
    if (this.#reconnectToast !== undefined) {
      toast.dismiss(this.#reconnectToast);
      this.#reconnectToast = undefined;
      toast.success("Speech-to-text reconnected", { autoClose: 3000 });
    }
  }
  onStop(error?: string, options?: { retry?: boolean }): void {
    if (error)
      log.warn(`${this.data.backend} stopped: ${error}${options?.retry && this.#wantRunning ? " (restarting)" : ""}`);
    else
      log.info(`${this.data.backend} stopped`);
    // a live caption must not stay frozen on screen while we're down
    this.tryCancelSentence();
    if (options?.retry && this.#wantRunning) {
      this.#scheduleRestart(error);
      return;
    }
    this.#wantRunning = false;
    this.#cancelRestart();
    if (this.#reconnectToast !== undefined) {
      toast.dismiss(this.#reconnectToast);
      this.#reconnectToast = undefined;
    }
    if (error) {
      toast(error, { type: "error", autoClose: false });
      this.serviceState.error = error;
    }
    this.#setStatus(ServiceNetworkState.disconnected);
  }
  onInterim(value: string): void {
    this.#sendInterim(value);
  }
  onFinal(value: string): void {
    this.#sendFinal(value);
  }

  #scheduleRestart(error?: string) {
    this.#stopInstance();
    // a session that ran for a while counts as healthy: start backing off again
    if (this.#connectedAt && Date.now() - this.#connectedAt > 60_000)
      this.#restartAttempt = 0;
    this.#connectedAt = 0;
    const delay = RESTART_DELAYS_MS[Math.min(this.#restartAttempt, RESTART_DELAYS_MS.length - 1)];
    this.#restartAttempt++;
    this.serviceState.error = error ?? "";
    this.#setStatus(ServiceNetworkState.connecting);
    log.warn(`restarting ${this.data.backend} in ${delay} ms (attempt ${this.#restartAttempt})`);
    if (this.#reconnectToast === undefined)
      this.#reconnectToast = toast(`Speech-to-text interrupted${error ? `: ${error}` : ""}. Reconnecting...`, { type: "warning", autoClose: false });
    this.#cancelRestart();
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = undefined;
      if (this.#wantRunning)
        this.#startInstance();
    }, delay) as unknown as number;
  }

  start() {
    log.info(`start requested: ${this.data.backend}`);
    this.stop();
    this.serviceState.error = "";
    this.#restartAttempt = 0;
    this.#wantRunning = true;
    this.#startInstance();
  }

  #startInstance() {
    let backend = this.data.backend;
    const serviceConstructor = backends[backend];
    if (!serviceConstructor) {
      this.#wantRunning = false;
      return;
    }

    // Each instance reports through its own receiver, so late callbacks from an
    // instance that was already replaced (e.g. its "stopped" after a restart)
    // can't change the state of the current one.
    let instance: ISpeechRecognitionService | undefined;
    const isCurrent = () => instance !== undefined && instance === this.#serviceInstance;
    const receiver: ISTTReceiver = {
      onStart: () => isCurrent() && this.onStart(),
      onStop: (error, options) => {
        if (!isCurrent()) return;
        this.#serviceInstance = undefined;
        this.onStop(error, options);
      },
      onInterim: value => isCurrent() && this.onInterim(value),
      onFinal: value => isCurrent() && this.onFinal(value),
    };
    instance = new serviceConstructor(receiver);
    this.#serviceInstance = instance;
    this.#setStatus(ServiceNetworkState.connecting);
    try {
      const pending = instance.start(this.data) as unknown;
      if (pending instanceof Promise)
        pending.catch(error => receiver.onStop(String(error?.message ?? error), { retry: true }));
    } catch (error) {
      receiver.onStop(String((error as Error)?.message ?? error), { retry: true });
    }
  }
}

export default Service_STT;
