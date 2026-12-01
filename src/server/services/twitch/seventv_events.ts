// 7TV EventAPI client: tells us right away when the channel's emote set changes
// (emote added, removed or renamed) or the channel switches to another set, so
// a new emote works on stream immediately instead of after the next refresh.
// https://github.com/SevenTV/EventAPI

const URL_V3 = "wss://events.7tv.io/v3";
const RECONNECT_DELAYS_MS = [1000, 5000, 15_000, 30_000, 60_000];
const DEFAULT_HEARTBEAT_MS = 30_000;

const enum Op {
  Dispatch = 0,
  Hello = 1,
  Heartbeat = 2,
  Reconnect = 4,
  Ack = 5,
  Error = 6,
  EndOfStream = 7,
  Subscribe = 35,
}

type Subscription = { type: string, condition: Record<string, string> };

export class SevenTVEvents {
  constructor(private onDispatch: (type: string, body: any) => void) {}

  #ws?: WebSocket;
  #subs: Subscription[] = [];
  #attempt = 0;
  #reconnectTimer?: number;
  #watchdog?: number;
  #lastSeen = 0;
  #heartbeatMs = DEFAULT_HEARTBEAT_MS;
  #key = "";

  /** Watches an emote set and a 7TV user. Calling again with the same ids does nothing. */
  watch(setId?: string, userId?: string) {
    const subs: Subscription[] = [];
    if (setId)
      subs.push({ type: "emote_set.update", condition: { object_id: setId } });
    if (userId)
      subs.push({ type: "user.update", condition: { object_id: userId } });
    const key = JSON.stringify(subs);
    if (key === this.#key && this.#ws)
      return;
    this.close();
    this.#key = key;
    this.#subs = subs;
    if (subs.length)
      this.#open();
  }

  close() {
    this.#key = "";
    this.#subs = [];
    clearTimeout(this.#reconnectTimer);
    clearInterval(this.#watchdog);
    this.#reconnectTimer = this.#watchdog = undefined;
    const ws = this.#ws;
    this.#ws = undefined;
    if (ws) {
      ws.onclose = ws.onmessage = ws.onerror = null;
      ws.close();
    }
  }

  #open() {
    let ws: WebSocket;
    try {
      ws = new WebSocket(URL_V3);
    } catch (error) {
      return this.#scheduleReconnect();
    }
    this.#ws = ws;
    this.#lastSeen = Date.now();

    ws.onmessage = (event) => {
      this.#lastSeen = Date.now();
      let msg: any;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      switch (msg?.op) {
        case Op.Hello:
          this.#attempt = 0;
          this.#heartbeatMs = Number(msg.d?.heartbeat_interval) || DEFAULT_HEARTBEAT_MS;
          for (const sub of this.#subs)
            ws.send(JSON.stringify({ op: Op.Subscribe, d: sub }));
          break;
        case Op.Dispatch:
          try {
            this.onDispatch(msg.d?.type, msg.d?.body);
          } catch (error) {
            console.warn("[7TV] failed to apply update", error);
          }
          break;
        case Op.Reconnect:
        case Op.EndOfStream:
          ws.close();
          break;
        case Op.Error:
          console.warn("[7TV] EventAPI error", msg.d);
          break;
      }
    };
    ws.onclose = () => {
      if (this.#ws !== ws)
        return;
      this.#ws = undefined;
      this.#scheduleReconnect();
    };

    // the server sends heartbeats; three missed ones mean the connection is dead
    clearInterval(this.#watchdog);
    this.#watchdog = setInterval(() => {
      if (this.#ws === ws && Date.now() - this.#lastSeen > this.#heartbeatMs * 3)
        ws.close();
    }, 5000) as unknown as number;
  }

  #scheduleReconnect() {
    clearInterval(this.#watchdog);
    if (!this.#subs.length)
      return;
    const delay = RECONNECT_DELAYS_MS[Math.min(this.#attempt, RECONNECT_DELAYS_MS.length - 1)];
    this.#attempt++;
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = setTimeout(() => this.#open(), delay) as unknown as number;
  }
}
