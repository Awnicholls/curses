import { STT_State } from "./schema";

export interface ISTTReceiver {
  onStart(): void;
  /**
   * The backend stopped. `retry` marks a problem that may fix itself (lost
   * connection, microphone unplugged): the service then restarts it with backoff
   * instead of leaving captions off for the rest of the stream.
   */
  onStop(error?: string, options?: { retry?: boolean }): void;
  onInterim(value: string): void;
  onFinal(value: string): void;
}

export interface ISTTService {
  start(params: STT_State): void;
  stop(): void;
  dispose(): void;
}

export interface ISTTServiceConstructor {
  new (receiver: ISTTReceiver): ISTTService;
}

export interface ISpeechRecognitionService {
  start(params: STT_State): void;
  stop(): void;
  dispose(): void;
}

export const enum SttMuteState {
  muted,
  pendingUnmute,
  unmuted,
}
