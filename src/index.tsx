// import "./wdyr"
import { installGlobalLogging } from "./utils/logger";
import ReactDOM           from "react-dom/client";
import "./style.css";
import ApiServer          from "./server";
import ApiClient          from "./client";
import ClientView         from "./client/ui/view";
import React, {ReactNode, Suspense} from "react";
import AppConfiguration   from "@/config";
import ApiShared          from "@/shared";
import ClientLoadingView from "./client/ui/view_loading";

declare global {
  interface Window {
    Config: AppConfiguration,
    ApiShared: ApiShared;
    ApiServer: ApiServer;
    ApiClient: ApiClient;
  }
}
window.global ||= window;

declare module 'react' {
  interface CSSProperties {
    '--uiscale'?: string
  }
}

// prevent rightclicks (allowed in dev so "Inspect" is available)
import.meta.env.PROD && window.addEventListener('contextmenu', e => {
  const ele = e.target as HTMLElement;
  if (ele.nodeName !== "INPUT" && ele.nodeName !== "TEXTAREA") {
    e.preventDefault();
    return false;
  }
}, false);

let root_ele = document.getElementById("root");
if (!root_ele)
  throw Error("Root not found");

// React 19 unmounts the whole app on an uncaught render error, leaving a blank
// screen. Show the error instead so it can be diagnosed.
function showFatalError(error: unknown, componentStack?: string) {
  console.error(error);
  const pre = document.createElement("pre");
  pre.style.cssText = "position:fixed;inset:0;margin:0;padding:16px;overflow:auto;z-index:99999;background:#1d1d1d;color:#ff8080;font:12px/1.4 monospace;white-space:pre-wrap;user-select:text";
  pre.textContent = "Curses crashed - please report this:\n\n" +
    (error instanceof Error ? `${error.message}\n\n${error.stack ?? ""}` : String(error)) +
    (componentStack ? `\n\nComponent stack:${componentStack}` : "");
  document.body.appendChild(pre);
}

const root = ReactDOM.createRoot(root_ele, {
  onUncaughtError: (error, info) => {
    showFatalError(error, info.componentStack);
  },
});

function renderView(view: ReactNode) {
  root && root.render(view);
}

const LazyServerView = React.lazy(() => import("./server/ui/editor-view"));

(async function () {
  // errors and warnings also go to the app's log file (desktop app only)
  installGlobalLogging();
  window.Config = new AppConfiguration();
  window.ApiShared = new ApiShared();
  window.ApiClient = new ApiClient();

  await window.Config.init();
  await window.ApiShared.init();
  
  if (window.Config.isClient()) {
    if('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js', { scope: '/', type: 'classic' }).then((sw) => {
        sw.addEventListener("updatefound", async _ => {
          console.log("found update");
          await sw.update();
          location.reload();
        } )
      });
    }
  }

  if (window.Config.isClient())
    renderView(<ClientLoadingView/>);
  // else
  //   renderView(<LazyServerView/>);

  // always load client api
  await window.ApiClient.init();

  // load server api only in app
  if (window.Config.isServer()) {
    const serverApi  = await import("./server");
    window.ApiServer = new serverApi.default();
    await window.ApiServer.init();
  }


  if (window.Config.isServer())
    document.documentElement.className = "host";

  if (window.Config.isClient())
    renderView(<ClientView/>);
  else
    renderView(<LazyServerView/>);
})();
