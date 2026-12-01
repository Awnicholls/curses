import {
  ISTTReceiver,
  ISTTService
} from "../types";

import { isEmptyValue } from "../../../../utils";
import { STT_State } from "../schema";

// Deepgram closes a stream that sends nothing for ~10 s; MediaRecorder keeps
// sending while recording, but a KeepAlive also covers paused/blocked audio.
const KEEPALIVE_MS = 8000;
// close codes that mean the key or request is wrong - retrying won't help
const FATAL_CLOSE_CODES = [1008, 4001, 4003];

export class STT_DeepgramService implements ISTTService {
  constructor(private bindings: ISTTReceiver) {}

  private socket?: WebSocket;
  private recorder?: MediaRecorder;
  private stream?: MediaStream;
  private keepAlive?: number;
  private stopping = false;

  get state() {
    return window.ApiServer.state.services.stt.data.deepgram
  }

  dispose(): void {
    this.stop();
  }

  async start(state: STT_State) {
    const { device, tier, ...required } = state.deepgram;
    if (Object.values(required).some(isEmptyValue))
      return this.bindings.onStop("Options missing");

    try {
      this.stream = await getMicrophone(device);
    } catch (error) {
      // the device may come back (unplugged / in use) - let the service retry
      return this.bindings.onStop(`[Deepgram] Microphone unavailable: ${(error as Error)?.message ?? error}`, { retry: true });
    }
    if (this.stopping)
      return this.releaseMic();

    const params = new URLSearchParams({
      punctuate: String(!!state.deepgram.punctuate),
      interim_results: String(!!state.deepgram.interim),
      language: state.deepgram.language,
      profanity_filter: String(!!state.deepgram.profanity),
    });
    // "tier" was replaced by "model" in Deepgram's API; old saved values still work as models
    if (tier)
      params.set("model", tier);

    this.recorder = new MediaRecorder(this.stream, { mimeType: "audio/webm" });
    this.socket = new WebSocket(`wss://api.deepgram.com/v1/listen?${params}`, ["token", state.deepgram.key]);

    this.recorder.addEventListener("dataavailable", (event) => {
      if (this.socket?.readyState === WebSocket.OPEN && event.data.size > 0)
        this.socket.send(event.data);
    });

    this.socket.onopen = () => {
      this.bindings.onStart();
      this.recorder?.start(250);
      this.keepAlive = setInterval(() => {
        if (this.socket?.readyState === WebSocket.OPEN)
          this.socket.send(JSON.stringify({ type: "KeepAlive" }));
      }, KEEPALIVE_MS) as unknown as number;
    };
    this.socket.onmessage = (e) => {
      try {
        const rec = JSON.parse(e.data);
        const transcript = rec?.channel?.alternatives?.[0]?.transcript;
        if (!transcript)
          return;
        if (rec.speech_final || rec.is_final)
          this.bindings.onFinal(transcript);
        else
          this.bindings.onInterim(transcript);
      } catch (error) {}
    };
    this.socket.onclose = (ev) => {
      this.cleanup();
      if (this.stopping)
        return this.bindings.onStop();
      const fatal = FATAL_CLOSE_CODES.includes(ev.code);
      this.bindings.onStop(
        fatal ? `[Deepgram] Connection refused - check the API key and settings (${ev.code}${ev.reason ? `: ${ev.reason}` : ""})` : `[Deepgram] Connection lost (${ev.code})`,
        { retry: !fatal }
      );
    };
  }

  private releaseMic() {
    this.stream?.getTracks().forEach(t => t.stop());
    this.stream = undefined;
  }

  private cleanup() {
    clearInterval(this.keepAlive);
    this.keepAlive = undefined;
    if (this.recorder && this.recorder.state !== "inactive")
      this.recorder.stop();
    this.recorder = undefined;
    this.releaseMic();
  }

  stop(): void {
    if (this.stopping)
      return;
    this.stopping = true;
    if (this.socket?.readyState === WebSocket.OPEN)
      this.socket.send(JSON.stringify({ type: "CloseStream" }));
    this.socket?.close();
    this.cleanup();
  }
}

// the saved device may be gone (unplugged, renamed) - fall back to the default one
async function getMicrophone(device: string) {
  if (device && device !== "default") {
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: device } } });
    } catch (error) {
      console.warn("[Deepgram] selected microphone unavailable, using the default one", error);
    }
  }
  return navigator.mediaDevices.getUserMedia({ audio: true });
}
