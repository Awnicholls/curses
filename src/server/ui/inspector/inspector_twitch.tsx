import { Twitch_State } from "@/server/services/twitch/schema";
import { FC, useState } from "react";
import { toast } from "react-toastify";
import { SiTwitch } from "react-icons/si";
import { useSnapshot } from "valtio";
import Tooltip from "../dropdown/Tooltip";
import Inspector from "./components";
import { InputCheckbox, InputMapObject, InputNetworkStatus, InputText, InputTextSource } from "./components/input";
import NiceModal from "@ebay/nice-modal-react";
import Modal from "../Modal";
import { useTranslation } from "react-i18next";

const EmotesInspector: FC = () => {
  return <>
    <Inspector.SubHeader>Emotes ({Object.keys(window.ApiServer.twitch.emotes.dictionary).length})</Inspector.SubHeader>
    <div className="grid grid-cols-8 gap-1">
      {Object.keys(window.ApiServer.twitch.emotes.dictionary).map((k, i) =>
        <Tooltip key={k} className="relative aspect-square" placement="top" content={k}>
          <img className="w-full h-full aspect-square object-contain" src={window.ApiServer.twitch.emotes.dictionary[k]} />
        </Tooltip>
      )
      }
    </div>
  </>
}

const EmotesModal: FC = () => {
  return (
    <Modal.Body width={420}>
      <Modal.Header>Emotes</Modal.Header>
      <Modal.Content>
        <div className="p-4 flex flex-col space-y-2">
          <div className="grid grid-cols-12 gap-1">
            {Object.keys(window.ApiServer.twitch.emotes.dictionary).map((k, i) => (
              <Tooltip key={k} className="relative aspect-square" placement="top" content={k}>
                <img className="w-full h-full aspect-square object-contain" src={window.ApiServer.twitch.emotes.dictionary[k]}/>
              </Tooltip>
            ))}
          </div>
        </div>
      </Modal.Content>
    </Modal.Body>
  );
}
NiceModal.register('twitch-emotes', (props) => <Modal.Base {...props}><EmotesModal /></Modal.Base>);
const EmotesMapModal: FC = () => {
  const {t} = useTranslation();
  const pr = useSnapshot(window.ApiServer.state.services.twitch.data);
  const up = <K extends keyof Twitch_State>(key: K, v: Twitch_State[K]) => window.ApiServer.patchService("twitch", s => s.data[key] = v);
  return (
    <Modal.Body width={420}>
      <Modal.Header>{t('twitch_emotes_remap.title')}</Modal.Header>
      <Modal.Content>
        <div className="p-4">
          <InputMapObject keyPlaceholder={t('twitch_emotes_remap.label_dictionary_key')} valuePlaceholder={t('twitch_emotes_remap.label_dictionary_value')} value={{...pr.emotesReplacements}} onChange={e => up("emotesReplacements", e)} label="common.field_dictionary" />
        </div>
      </Modal.Content>
    </Modal.Body>
  );
}
NiceModal.register('twitch-emotes-map', (props) => <Modal.Base {...props}><EmotesMapModal /></Modal.Base>);

const SOURCE_LABELS: Record<string, string> = {
  twitchGlobal: "Twitch global", twitchChannel: "Twitch channel",
  stvGlobal: "7TV global", stvChannel: "7TV channel",
  bttvGlobal: "BTTV global", bttvChannel: "BTTV channel",
  ffzGlobal: "FFZ global", ffzChannel: "FFZ channel",
};

// emote count per provider, and which ones are failing (they retry on their own)
const EmoteSourcesStatus: FC = () => {
  const {t} = useTranslation();
  const status = useSnapshot(window.ApiServer.twitch.emotes.status);
  return <div className="grid grid-cols-2 gap-x-4 text-xs">
    {Object.entries(SOURCE_LABELS).map(([key, label]) => {
      const s = status[key as keyof typeof status];
      return <div key={key} className="flex justify-between" title={s.error}>
        <span className="text-base-content/60">{label}</span>
        <span className={s.error ? "text-warning font-semibold" : "font-semibold"}>{s.error ? t('twitch.emotes_retrying') : s.count}</span>
      </div>;
    })}
  </div>;
}

const Inspector_Twitch: FC = () => {
  const {t} = useTranslation();
  const {user, liveStatus} = useSnapshot(window.ApiServer.twitch.state);
  const chatState = useSnapshot(window.ApiServer.twitch.chat.state);
  const handleLogin = () => window.ApiServer.twitch.login();
  const handleLogout = () => window.ApiServer.twitch.logout();
  const handleShowEmotes = () => NiceModal.show('twitch-emotes');
  const handleShowEmotesMapper = () => NiceModal.show('twitch-emotes-map');
  const [refreshing, setRefreshing] = useState(false);
  const handleRefreshEmotes = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const count = await window.ApiServer.twitch.refreshEmotes();
      toast.success(t('twitch.toast_emotes_refreshed', { count }));
    } finally {
      setRefreshing(false);
    }
  };
  const pr = useSnapshot(window.ApiServer.state.services.twitch.data);
  const up = <K extends keyof Twitch_State>(key: K, v: Twitch_State[K]) => window.ApiServer.patchService("twitch", s => s.data[key] = v);
  return <Inspector.Body>
    <Inspector.Header><SiTwitch/> {t('twitch.title')}</Inspector.Header>
    <Inspector.Content>
      {user && <div className="flex items-center space-x-4">
        <img className="rounded-full aspect-square w-10 ring-2 ring-success ring-offset-base-100 ring-offset-2" src={user.profilePictureUrl} />
        <div className="flex flex-col">
          <div className="font-semibold">{user.name}</div>
          <div className="text-xs link link-warning link-hover font-medium" onClick={handleLogout}>{t('twitch.btn_logout')}</div>
        </div>
      </div>}

      {!user && <button className="btn gap-2 border-none" style={{backgroundColor: "#9147ff", color: "#fff"}} onClick={handleLogin}><SiTwitch size={20}/> {t('twitch.btn_login')}</button>}
      <Inspector.Switchable visible={!!user}>
        <InputNetworkStatus label="twitch.status_stream" connectedLabel={t('common.status_online')} disconnectedLabel={t('common.status_offline')} value={liveStatus} />
        <InputNetworkStatus label="twitch.status_chat" value={chatState.connection} />
        <InputCheckbox label="twitch.field_enable_chat" value={pr.chatEnable} onChange={e => up("chatEnable", e)} />
        <Inspector.Switchable visible={pr.chatEnable}>
          <InputCheckbox label="twitch.field_post_in_chat" value={pr.chatPostEnable} onChange={e => up("chatPostEnable", e)} />
          <Inspector.Description>{t('twitch.field_post_in_chat_desc')}</Inspector.Description>
          <InputCheckbox label="twitch.field_post_in_chat_live" value={pr.chatPostLive} onChange={e => up("chatPostLive", e)} />
          <InputText label="twitch.field_post_in_chat_delay" type="number" value={pr.chatSendDelay} onChange={e => up("chatSendDelay", e.target.value)} />
          <InputTextSource label="common.field_text_source" value={pr.chatPostSource} onChange={e => up("chatPostSource", e)} />
          <InputCheckbox label="common.field_use_keyboard_input" value={pr.chatPostInput} onChange={e => up("chatPostInput", e)} />
          <InputCheckbox label="twitch.field_chat_text" value={pr.chatReceiveEnable} onChange={e => up("chatReceiveEnable", e)} />
          <Inspector.Description>{t('twitch.field_chat_text_desc')}</Inspector.Description>
        </Inspector.Switchable>
        <Inspector.SubHeader>{t('twitch.section_emotes')}</Inspector.SubHeader>
        <span>
          <span className="link link-accent link-hover font-semibold text-xs" onClick={handleShowEmotes}>{t('twitch.btn_show_emotes')}</span> | <span className="link link-accent link-hover font-semibold text-xs" onClick={handleShowEmotesMapper}>{t('twitch.btn_remap_emotes')}</span> | <span className="link link-accent link-hover font-semibold text-xs" onClick={handleRefreshEmotes}>{refreshing ? t('twitch.btn_refreshing_emotes') : t('twitch.btn_refresh_emotes')}</span>
        </span>
        <InputCheckbox label="twitch.field_enable_captions_emotes" value={pr.emotesEnableReplacements} onChange={e => up("emotesEnableReplacements", e)} />
        <InputCheckbox label="twitch.field_emotes_spoken" value={pr.emotesSpoken} onChange={e => up("emotesSpoken", e)} />
        <Inspector.Description>{t('twitch.field_emotes_spoken_desc')}</Inspector.Description>
        {!pr.emotesSpoken && <InputCheckbox label="twitch.field_case_sensitive" value={pr.emotesCaseSensitive} onChange={e => up("emotesCaseSensitive", e)} />}
        <EmoteSourcesStatus />
      </Inspector.Switchable>
    </Inspector.Content>
  </Inspector.Body>
}

export default Inspector_Twitch;
