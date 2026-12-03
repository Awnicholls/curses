import { STT_Backends, STT_State } from "@/server/services/stt/schema";
import { ServiceNetworkState } from "@/types";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { FC, useEffect, useState } from "react";
import { RiCharacterRecognitionFill, RiUserVoiceFill } from "react-icons/ri";
import { SiGooglechrome, SiMicrosoftedge } from "react-icons/si";
import { useSnapshot } from "valtio";
import { azureLanguages, deepGramLangs, nativeLangs } from "../../services/stt/stt_data";
import { whisperStats } from "../../services/stt/services/whisper";
import { openLogFolder } from "@/utils/logger";
import { toast } from "react-toastify";
import ServiceButton from "../service-button";
import Inspector from "./components";
import { InputCheckbox, InputMapObject, InputMappedGroupSelect, InputSelect, InputText, InputWebAudioInput } from "./components/input";
import NiceModal from "@ebay/nice-modal-react";
import Modal from "../Modal";
import { useTranslation } from 'react-i18next';

const Native: FC = () => {
  const {t} = useTranslation();
  const pr = useSnapshot(window.ApiServer.state.services.stt.data.native);
  const updateLanguage = (value: { group: string, option: string }) => {
    window.ApiServer.state.services.stt.data.native.language       = value.option;
    window.ApiServer.state.services.stt.data.native.language_group = value.group;
  };
  return <>
    <Inspector.SubHeader>{t('stt.native_title')}</Inspector.SubHeader>
    <InputMappedGroupSelect
      labelGroup="common.field_language"
      labelOption="common.field_dialect"
      value={{ option: pr.language, group: pr.language_group }}
      onChange={updateLanguage}
      library={nativeLangs} />
    {/* <div className="p-2 border-2 border-error rounded-lg text-xs space-y-2 flex flex-col">
      <span className="font-bold text-error">Experimental. Might be unstable on some PCs.</span>
      <span className="font-bold text-error">Auto start is disabled.</span>
      <span className="font-bold">How to test</span>
      Just keep it on in the background for 10-15 minutes and say something every minute or two.</div> */}
  </>
}

const Browser: FC = () => {
  const {t} = useTranslation();
  const handleOpen = () => {
    invoke("plugin:web|open_browser", {
      data: {
        browser: "chrome",
        url: `http://localhost:${window.Config.serverNetwork.port}/mic.html`
      }
    });
  };

  const handleOpenEdge = () => {
    invoke("plugin:web|open_browser", {
      data: {
        browser: "msedge",
        url: `http://localhost:${window.Config.serverNetwork.port}/mic.html`
      }
    });
  };

  const handleStartStt = () => {
    invoke("plugin:windows_stt|start");
  };
  return <>
    <Inspector.SubHeader>{t('stt.browser_title')}</Inspector.SubHeader>
    <button className="btn btn-sm btn-neutral gap-2" onClick={handleOpen}><SiGooglechrome/> Open Chrome</button>
    <button className="btn btn-sm btn-neutral gap-2" onClick={handleOpenEdge}><SiMicrosoftedge/> Open Edge</button>
  </>
}


const Azure: FC = () => {
  const {t} = useTranslation();
  const pr = useSnapshot(window.ApiServer.state.services.stt.data.azure);
  const up = <K extends keyof STT_State["azure"]>(key: K, v: STT_State["azure"][K]) => window.ApiServer.state.services.stt.data.azure[key] = v;

  const updateLanguage = (value: { group: string, option: string }) => {
    window.ApiServer.state.services.stt.data.azure.language       = value.option;
    window.ApiServer.state.services.stt.data.azure.language_group = value.group;
  };

  const updateSecondaryLanguage = (value: { group: string, option: string }) => {
    window.ApiServer.state.services.stt.data.azure.secondary_language       = value.option;
    window.ApiServer.state.services.stt.data.azure.secondary_language_group = value.group;
  };

  return <>
    <Inspector.SubHeader>{t('stt.azure_title')}</Inspector.SubHeader>
    <InputText label="stt.azure_key" type="password" value={pr.key} onChange={e => up("key", e.target.value)} />
    <InputText label="stt.azure_location" value={pr.location} onChange={e => up("location", e.target.value)} />

    <InputWebAudioInput value={pr.device} onChange={e => up("device", e)} label="common.field_input_device"/>

    <div className=" divider"></div>
    <InputMappedGroupSelect
      labelGroup="common.field_language"
      labelOption="common.field_dialect"
      value={{ option: pr.language, group: pr.language_group }}
      onChange={updateLanguage}
      library={azureLanguages} />
    <InputCheckbox label="stt.azure_use_secondary_language" onChange={e => up("use_secondary_language", e)} value={pr.use_secondary_language} />
    <Inspector.Switchable visible={pr.use_secondary_language}>
      <InputMappedGroupSelect
        labelGroup="stt.azure_secondary_language"
        labelOption="common.field_dialect"
        value={{ option: pr.secondary_language, group: pr.secondary_language_group }}
        onChange={updateSecondaryLanguage}
        library={azureLanguages} />
    </Inspector.Switchable>

    <InputSelect 
      label="stt.azure_profanity"
      options={[
        { label: t('stt.azure_profanity_masked'), value: 'masked' },
        { label: t('stt.azure_profanity_removed'), value: 'removed' },
        { label: t('stt.azure_profanity_raw'), value: 'raw' },
      ]}
      value={pr.profanity}
      onValueChange={e => up("profanity", e)}
    />
    <InputText type="number" step="1" label="stt.azure_silence_timeout" value={pr.silenceTimeout} onChange={e => up("silenceTimeout", e.target.value)} />
    <InputCheckbox label="stt.field_enable_interim_results" onChange={e => up("interim", e)} value={pr.interim} />
  </>
}

const Deepgram: FC = () => {
  const {t} = useTranslation();
  const pr = useSnapshot(window.ApiServer.state.services.stt.data.deepgram);
  const up = <K extends keyof STT_State["deepgram"]>(key: K, v: STT_State["deepgram"][K]) => window.ApiServer.state.services.stt.data.deepgram[key] = v;

  const updateLanguage = (value: { group: string, option: string }) => {
    window.ApiServer.state.services.stt.data.deepgram.language       = value.option;
    window.ApiServer.state.services.stt.data.deepgram.language_group = value.group;
  };

  return <>
    <Inspector.SubHeader>{t('stt.deepgram_title')}</Inspector.SubHeader>
    <InputText label="stt.deepgram_key" type="password" value={pr.key} onChange={e => up("key", e.target.value)} />

    <InputWebAudioInput value={pr.device} onChange={e => up("device", e)} label="common.field_input_device"/>
    <InputMappedGroupSelect
      labelGroup="common.field_language"
      labelOption="common.field_dialect"
      value={{ option: pr.language, group: pr.language_group }}
      onChange={updateLanguage}
      library={deepGramLangs} />

    <InputSelect options={[
      { label: 'Nova-3 (most accurate)', value: 'nova-3' },
      { label: 'Nova-2', value: 'nova-2' },
      { label: 'Enhanced (legacy)', value: 'enhanced' },
      { label: 'Base (legacy)', value: 'base' },
    ]} label="stt.deepgram_quality" value={pr.tier} onValueChange={e => up("tier", e)} />

    <span className="text-base-content/60 text-xs">
      {t('stt.deepgram_quality_notice')}
      <br />
      <a className="link link-primary link-hover" target="_blank" href="https://developers.deepgram.com/documentation/features/language/#language-options">{t('stt.deepgram_quality_notice_link')}</a>
    </span>

    <InputCheckbox label="stt.field_enable_interim_results" onChange={e => up("interim", e)} value={pr.interim} />
    <InputCheckbox label="stt.deepgram_profanity" onChange={e => up("profanity", e)} value={pr.profanity} />
    <InputCheckbox label="stt.deepgram_punctuate" onChange={e => up("punctuate", e)} value={pr.punctuate} />
  </>
}

const Speechly: FC = () => {
  const {t} = useTranslation();
  const pr = useSnapshot(window.ApiServer.state.services.stt.data.speechly);
  const up = <K extends keyof STT_State["speechly"]>(key: K, v: STT_State["speechly"][K]) => window.ApiServer.state.services.stt.data.speechly[key] = v;

  return <>
    <Inspector.SubHeader>{t('stt.speechly_title')}</Inspector.SubHeader>
    <InputWebAudioInput value={pr.device} onChange={e => up("device", e)} label="common.field_input_device"/>
    <InputText label="stt.speechly_appid" type="password" value={pr.key} onChange={e => up("key", e.target.value)} />
  </>
}

type WhisperModel = { id: string, label: string, size_mb: number, downloaded: boolean };

const Whisper: FC = () => {
  const {t} = useTranslation();
  const pr = useSnapshot(window.ApiServer.state.services.stt.data.whisper);
  const up = <K extends keyof STT_State["whisper"]>(key: K, v: STT_State["whisper"][K]) => window.ApiServer.state.services.stt.data.whisper[key] = v;

  const [models, setModels] = useState<WhisperModel[]>([]);
  const [progress, setProgress] = useState<Record<string, number>>({});
  const [error, setError] = useState("");

  const refresh = () => invoke<WhisperModel[]>("plugin:whisper|list_models").then(setModels).catch(e => setError(String(e)));

  useEffect(() => {
    refresh();
    const unlisten = listen<{ id: string, downloaded: number, total: number }>("whisper-download", e => {
      const { id, downloaded, total } = e.payload;
      setProgress(p => ({ ...p, [id]: total ? Math.round(downloaded / total * 100) : 0 }));
    });
    return () => { unlisten.then(f => f()); };
  }, []);

  const selected = models.find(m => m.id === pr.model);
  const downloading = selected ? selected.id in progress : false;

  const handleDownload = async () => {
    if (!selected) return;
    setError("");
    setProgress(p => ({ ...p, [selected.id]: 0 }));
    try {
      await invoke("plugin:whisper|download_model", { id: selected.id });
    } catch (e) {
      setError(String(e));
    }
    setProgress(({ [selected.id]: _, ...rest }) => rest);
    refresh();
  };

  const handleDelete = async () => {
    if (!selected) return;
    await invoke("plugin:whisper|delete_model", { id: selected.id }).catch(e => setError(String(e)));
    refresh();
  };

  const formatSize = (mb: number) => mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${mb} MB`;

  return <>
    <Inspector.SubHeader>{t('stt.whisper_title')}</Inspector.SubHeader>
    <InputWebAudioInput value={pr.device} onChange={e => up("device", e)} label="common.field_input_device"/>
    <InputSelect
      options={models.map(m => ({ label: `${m.downloaded ? "✓ " : ""}${m.label} · ${formatSize(m.size_mb)}`, value: m.id }))}
      label="stt.whisper_model" value={pr.model} onValueChange={e => up("model", e as STT_State["whisper"]["model"])} />
    {selected && !selected.downloaded && (
      <button className="btn btn-sm btn-neutral" disabled={downloading} onClick={handleDownload}>
        {downloading ? `${t('stt.whisper_downloading')} ${progress[selected.id]}%` : `${t('stt.whisper_download')} (${formatSize(selected.size_mb)})`}
      </button>
    )}
    {selected?.downloaded && (
      <span className="link link-error link-hover text-xs" onClick={handleDelete}>{t('stt.whisper_delete')}</span>
    )}
    {error && <span className="text-error text-xs">{error}</span>}
    <InputSelect options={[
      { label: t('stt.whisper_quality_fast'), value: "fast" },
      { label: t('stt.whisper_quality_balanced'), value: "balanced" },
      { label: t('stt.whisper_quality_accurate'), value: "accurate" },
    ]} label="stt.whisper_quality" value={pr.quality} onValueChange={e => up("quality", e as STT_State["whisper"]["quality"])} />
    <Inspector.Description>{t('stt.whisper_quality_desc')}</Inspector.Description>
    <InputCheckbox label="stt.whisper_interim" value={pr.interim} onChange={e => up("interim", e)} />
    <InputCheckbox label="stt.whisper_vad" value={pr.vad} onChange={e => up("vad", e)} />
    <InputText label="stt.whisper_prompt" value={pr.prompt} onChange={e => up("prompt", e.target.value)} />
    <Inspector.Description>{t('stt.whisper_prompt_desc')}</Inspector.Description>
    <InputText type="number" step="50" min="300" label="stt.whisper_pause" value={pr.pause} onChange={e => up("pause", e.target.value)} />
    <Inspector.Description>{t('stt.whisper_pause_desc')}</Inspector.Description>
    <InputText type="number" step="1" min="0" label="stt.whisper_threads" value={pr.threads} onChange={e => up("threads", e.target.value)} />
    <Inspector.SubHeader>{t('stt.whisper_mic_title')}</Inspector.SubHeader>
    <InputCheckbox label="stt.whisper_noise_suppression" value={pr.noiseSuppression} onChange={e => up("noiseSuppression", e)} />
    <InputCheckbox label="stt.whisper_auto_gain" value={pr.autoGain} onChange={e => up("autoGain", e)} />
    <InputCheckbox label="stt.whisper_echo_cancellation" value={pr.echoCancellation} onChange={e => up("echoCancellation", e)} />
    <Inspector.Description>{t('stt.whisper_notice')}</Inspector.Description>
  </>
}

// live performance numbers, shown while Whisper runs
const WhisperStats: FC = () => {
  const {t} = useTranslation();
  const stats = useSnapshot(whisperStats);
  if (!stats.running)
    return null;
  const slow = stats.rtf > 0.7 || stats.behind;
  return <div className="text-xs flex flex-col gap-1 rounded-box bg-base-200 p-2">
    <div className="flex justify-between"><span>{t('stt.whisper_stats_latency')}</span><span className="font-semibold">{stats.latencyMs} ms</span></div>
    <div className="flex justify-between"><span>{t('stt.whisper_stats_load')}</span><span className={slow ? "font-semibold text-warning" : "font-semibold"}>{Math.round(stats.rtf * 100)}%</span></div>
    <div className="flex justify-between"><span>{t('stt.whisper_stats_vad')}</span><span className="font-semibold">{stats.vad ? t('common.status_online') : t('common.status_offline')}</span></div>
    {slow && <span className="text-warning">{t('stt.whisper_stats_slow')}</span>}
  </div>
}

const WordsReplacementModal: FC = () => {
  const {t} = useTranslation();
  const data = useSnapshot(window.ApiServer.state.services.stt);

  const up = <K extends keyof STT_State>(key: K, v: STT_State[K]) => window.ApiServer.patchService("stt", s => s.data[key] = v);

  return <Modal.Body width={420}>
    <Modal.Header>{t('word_replacements.title')}</Modal.Header>
    <Modal.Content>
      <div className="p-4 flex flex-col space-y-2">
        <InputCheckbox label="word_replacements.field_ignore_case" value={data.data.replaceWordsIgnoreCase} onChange={v => up("replaceWordsIgnoreCase", v)}/>
        {data.data.replaceWordsIgnoreCase && <>
          <InputCheckbox label="word_replacements.field_preserve_capitalization" value={data.data.replaceWordsPreserveCase} onChange={v => up("replaceWordsPreserveCase", v)}/>
          <Inspector.Description>{t('word_replacements.field_preserve_capitalization_desc')}</Inspector.Description>
        </>}
        <InputMapObject keyPlaceholder={t('word_replacements.label_dictionary_key')} valuePlaceholder={t('word_replacements.label_dictionary_value')} addLabel={t('common.btn_add')} value={{...data.data.replaceWords}} onChange={e => up("replaceWords", e)} label="" />
      </div>
    </Modal.Content>
  </Modal.Body>
}
NiceModal.register('stt-replacements', (props) => <Modal.Base {...props}><WordsReplacementModal /></Modal.Base>);

const Inspector_STT: FC = () => {
  const {t} = useTranslation();
  const data = useSnapshot(window.ApiServer.state.services.stt);
  const state = useSnapshot(window.ApiServer.stt.serviceState);

  const handleStart = (v: boolean) => window.ApiServer.state.services.stt.showActionButton = v;
  const up = <K extends keyof STT_State>(key: K, v: STT_State[K]) => window.ApiServer.patchService("stt", s => s.data[key] = v);

  const handleShowReplacements = () => {
    NiceModal.show('stt-replacements');
  }

  return <Inspector.Body>
    <Inspector.Header><RiUserVoiceFill /> {t('stt.title')}</Inspector.Header>
    <Inspector.Content>
      <InputCheckbox label="common.field_action_bar" onChange={handleStart} value={data.showActionButton} />
      <InputCheckbox label="common.field_auto_start" value={data.data.autoStart} onChange={e => up("autoStart", e)} />
      <InputCheckbox label="stt.field_stop_with_stream" value={data.data.stopWithStream} onChange={e => up("stopWithStream", e)} />
      <span className="link link-accent link-hover font-semibold flex items-center gap-2 text-sm" onClick={handleShowReplacements}><RiCharacterRecognitionFill/>{t('common.btn_edit_replacements')}</span>
      <Inspector.Deactivatable active={state.status === ServiceNetworkState.disconnected}>
        <InputSelect options={[
          { label: "Native", value: STT_Backends.native },
          { label: "Browser", value: STT_Backends.browser },
          { label: "Azure", value: STT_Backends.azure },
          { label: "Deepgram", value: STT_Backends.deepgram },
          { label: "Speechly", value: STT_Backends.speechly },
          { label: "Whisper (local)", value: STT_Backends.whisper }
        ]} label="common.field_service" value={data.data.backend} onValueChange={e => up("backend", e as STT_Backends)} />

        {data.data.backend === STT_Backends.browser && <Browser />}
        {data.data.backend === STT_Backends.azure && <Azure />}
        {data.data.backend === STT_Backends.deepgram && <Deepgram />}
        {data.data.backend === STT_Backends.speechly && <Speechly />}
        {data.data.backend === STT_Backends.whisper && <Whisper />}
        {data.data.backend === STT_Backends.native && <Native />}
      </Inspector.Deactivatable>

      {data.data.backend !== STT_Backends.browser && <ServiceButton status={state.status} onStart={() => window.ApiServer.stt.start()} onStop={() => window.ApiServer.stt.stop()} />}
      {data.data.backend === STT_Backends.whisper && <WhisperStats />}
      <span className="link link-hover text-xs text-base-content/60" onClick={() => openLogFolder().catch(e => toast.error(String(e)))}>{t('stt.open_logs')}</span>
      <div className="pt-8">
        <InputCheckbox label='stt.field_uwu_filter' onChange={e => up("uwu", e)} value={data.data.uwu} />
        <Inspector.Description>{t('stt.field_uwu_filter_desc')}</Inspector.Description>
      </div>
    </Inspector.Content>
  </Inspector.Body>
}

export default Inspector_STT;
