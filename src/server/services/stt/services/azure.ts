import {
  ISTTReceiver,
  ISTTService
} from "../types";

import {
  AudioConfig,
  AutoDetectSourceLanguageConfig,
  CancellationErrorCode,
  LanguageIdMode,
  PropertyId,
  SpeechConfig,
  SpeechRecognizer,
} from "microsoft-cognitiveservices-speech-sdk";
import { isEmptyValue } from "../../../../utils";
import { STT_State } from "../schema";

export class STT_AzureService implements ISTTService {
  constructor(private bindings: ISTTReceiver) {}

  #instance?: SpeechRecognizer;

  dispose(): void {}

  get state() {
    return window.ApiServer.state.services.stt.data.azure;
  }

  start(state: STT_State): void {
    // ignore device for now
    const { device, ...rest } = this.state;
    if (Object.values(rest).some(isEmptyValue))
      return this.bindings.onStop("Options missing");

    const speechConfig = SpeechConfig.fromSubscription(
      state.azure.key,
      state.azure.location
    );
    speechConfig.speechRecognitionLanguage = state.azure.language;
    speechConfig.setProperty(
      PropertyId.SpeechServiceResponse_ProfanityOption,
      state.azure.profanity
    );
    speechConfig.setProperty(
      PropertyId.SpeechServiceConnection_InitialSilenceTimeoutMs,
      "60000"
    );
    speechConfig.setProperty(
      PropertyId.SpeechServiceConnection_EndSilenceTimeoutMs,
      ((parseInt(state.azure.silenceTimeout) || 20) * 1000).toString()
    );
    speechConfig.enableDictation();

    const langConfig = AutoDetectSourceLanguageConfig.fromLanguages(state.azure.secondary_language && state.azure.use_secondary_language ? 
      [state.azure.language, state.azure.secondary_language] : [state.azure.language]);
    langConfig.mode = LanguageIdMode.Continuous;
    const audioConfig = AudioConfig.fromMicrophoneInput(state.azure.device);
    this.#instance = SpeechRecognizer.FromConfig(
      speechConfig,
      langConfig,
      audioConfig
    );

    this.#instance.sessionStarted = () => this.bindings.onStart();
    // the session ending on its own (not through stop()) is unexpected - restart it
    this.#instance.sessionStopped = () => this.bindings.onStop(undefined, { retry: !this.#stopping });
    this.#instance.canceled = (r, e) => {
      if (this.#stopping) return;
      if (e.errorCode === CancellationErrorCode.NoError)
        return this.bindings.onStop(undefined, { retry: true });
      // wrong key, region or settings won't fix themselves; network problems might
      const fatal = [
        CancellationErrorCode.AuthenticationFailure,
        CancellationErrorCode.BadRequestParameters,
        CancellationErrorCode.Forbidden,
      ].includes(e.errorCode);
      this.bindings.onStop(`[Azure] ${CancellationErrorCode[e.errorCode]}${e.errorDetails ? `: ${e.errorDetails}` : ""}`, { retry: !fatal });
    };

    this.#instance.recognizing = (s, e) => {
      state.azure.interim &&
      !!e.result.text &&
      this.bindings.onInterim(e.result.text);
    }
    this.#instance.recognized = (s, e) => this.bindings.onFinal(e.result.text);
    this.#instance?.startContinuousRecognitionAsync();
  }

  #stopping = false;

  stop(): void {
    if (this.#stopping) return;
    this.#stopping = true;
    const instance = this.#instance;
    instance?.stopContinuousRecognitionAsync(
      () => {
        instance?.close();
        this.bindings.onStop();
      },
      () => {
        instance?.close();
      }
    );
  }
}
