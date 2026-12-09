// The live socket of the Game on screen (protocol.md "The live socket (v3)"): a one-use ticket from
// `POST /v3/live/ticket`, then `GET /v3/live` offering `chessfax.v3` and `ticket.<ticket>`. The socket
// only says that something happened: the Game is read with `/v3/sync` when it opens and after every
// pushed entry, never from the push itself, and polling stays the complete fallback. A socket also
// says whether both players are here (presence).
//
// When it closes or fails, it follows "What a client does when the socket closes or fails":
// - 4001 (another socket took the Seat): no reconnect until the player opens the Game again;
// - a refused or failed open: one new ticket at once, then a read and another try after 5 s,
//   doubling to 60 s; an open resets the wait;
// - any other close: a read, which says why, then a new ticket.
// The ticket's `expiresAt` is the Relay's clock, so it is never compared with this one: a ticket is
// used at once.
//
// No DOM: WebSocket and the timers are passed in, so Node tests it (scripts/relay-play-test.mjs).

export const PING_MS = 5_000;
export const FIRST_WAIT_MS = 5_000;
export const MAX_WAIT_MS = 60_000;
/** The close code of a socket another socket of the same Seat took over. */
const TAKEN = 4001;

export class LiveSocket {
  /**
   * The socket of [gameId] for [client]. [onChange] runs after every read it caused and every change
   * of `state` or `live`.
   */
  constructor({ client, gameId, WebSocket = globalThis.WebSocket, onChange = () => {}, timers = globalThis, waits = {} }) {
    this.client = client;
    this.gameId = gameId;
    this.WebSocket = WebSocket;
    this.onChange = onChange;
    this.timers = timers;
    this.waits = { ping: PING_MS, first: FIRST_WAIT_MS, max: MAX_WAIT_MS, ...waits };
    /** "connecting", "open", "waiting" (between tries), "taken" (4001) or "stopped". */
    this.state = "connecting";
    /** Both players are here, by the Relay's latest presence message. */
    this.live = false;
    this.socket = null;
    this.failures = 0;
    this.wait = this.waits.first;
    this.timer = null;
    this.pinger = null;
  }

  start() {
    this.open();
    return this;
  }

  /** Closes the socket for good: the Game left the screen, or the page was hidden. */
  stop() {
    this.state = "stopped";
    this.live = false;
    this.timers.clearTimeout(this.timer);
    this.timers.clearInterval(this.pinger);
    const socket = this.socket;
    this.socket = null;
    socket?.close(1000);
  }

  async open() {
    if (this.state === "stopped") return;
    this.state = "connecting";
    const got = await this.client.liveTicket(this.gameId);
    if (this.state === "stopped") return;
    if (!got.ticket) return this.failed();
    const socket = new this.WebSocket(this.client.liveUrl(), ["chessfax.v3", `ticket.${got.ticket}`]);
    this.socket = socket;
    let opened = false;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      opened = true;
      this.failures = 0;
      this.wait = this.waits.first;
      this.state = "open";
      this.pinger = this.timers.setInterval(() => socket.send(JSON.stringify({ type: "ping" })), this.waits.ping);
      this.read();
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.type === "entry") this.read();
      if (message.type === "presence" && message.live !== this.live) {
        this.live = message.live === true;
        this.onChange();
      }
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.live = false;
      this.timers.clearInterval(this.pinger);
      if (event.code === TAKEN) {
        this.state = "taken";
        this.onChange();
      } else if (!opened) {
        this.failed();
      } else {
        this.read().then(() => this.open());
      }
    };
  }

  /** A refused or failed open: one new ticket at once, then a read and a wait before each try. */
  async failed() {
    this.failures++;
    if (this.failures === 1) return this.open();
    await this.read();
    if (this.state === "stopped") return;
    this.state = "waiting";
    this.timer = this.timers.setTimeout(() => this.open(), this.wait);
    this.wait = Math.min(this.wait * 2, this.waits.max);
    this.onChange();
  }

  /** Reads the Game through the Client's queue; a Game that stopped (gone, out of sync) needs no socket. */
  async read() {
    await this.client.run(() => this.client.refresh(this.gameId));
    if (this.client.game(this.gameId)?.halt) this.stop();
    this.onChange();
  }
}
