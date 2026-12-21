// The browser end of online co-op: PeerJS gives each room a name on its free
// public broker, which only passes the handshake along; the game itself runs
// over a direct WebRTC data channel between the two devices. When that does
// not come up (a router that will not connect them), a public MQTT broker
// carries the messages instead (relay-link.ts). The library is loaded on
// demand, so players who never go online never download it.
import type { DataConnection, MediaConnection, Peer } from 'peerjs';
import {
  iceServers,
  makeCode,
  type Link,
  type Msg,
  type VoiceLink,
} from '@/lib/game/net';
import { deriveRoom } from '@/lib/game/relay-crypto';
import { savedRelay } from './relay';
import { MAX_LINKS, joinRelay, listenRelay, type RelayHandle } from './relay-link';

// Keeps our rooms apart from any other program using the same broker.
const PREFIX = 'osbb17-';
// A room's name on the broker. The code is the room's secret (the relay's key
// is made from it), so the broker gets only the tag made from the code, the
// same one that names the relay's topics, and never the code itself.
async function peerName(code: string): Promise<string> {
  return PREFIX + (await deriveRoom(code)).tag;
}
// How long a direct connection gets before the relay joins in, and how long
// the whole attempt may take.
const DIRECT_WAIT = 7000;
const JOIN_TIMEOUT = 32000;
const OPEN_TIMEOUT = 15000;
// How often a room that lost its name on the broker asks for it back, and how
// long a guest keeps looking for a room the broker does not know.
const REVIVE_EVERY = 3000;
// A room resumed asks for its old name this many times, this far apart.
const RESUME_TRIES = 12;
const RESUME_EVERY = 2500;
const NOT_FOUND_WAIT = 14000;
// The default servers of PeerJS include a free relay that no longer exists, so
// the list is our own: public STUN, and the player's relay if they set one up.
const options = () => ({
  debug: 0,
  config: { iceServers: iceServers(savedRelay()) },
});
// ?relay=only in the address skips the direct connection (for testing, and for
// a player whose direct connection keeps failing).
const relayOnly = () =>
  typeof location !== 'undefined' && /[?&]relay=only\b/.test(location.search);

// Sound between the two ends of a direct link: each end calls the other with
// its microphone, and answers the other's call without one (to listen).
class PeerVoice implements VoiceLink {
  onStream: ((stream: MediaStream | null) => void) | null = null;
  stream: MediaStream | null = null;
  private out: MediaConnection | null = null;
  private heard: MediaConnection | null = null;
  private answer = (call: MediaConnection) => {
    // Only the partner of this link is listened to (the other links of the room
    // have their own listeners on the same peer).
    if (call.peer !== this.remote) return;
    this.heard?.close();
    this.heard = call;
    call.answer();
    call.on('stream', (stream) => {
      this.stream = stream;
      this.onStream?.(stream);
    });
    const ended = () => {
      if (this.heard !== call) return;
      this.heard = null;
      this.stream = null;
      this.onStream?.(null);
    };
    call.on('close', ended);
    call.on('error', ended);
  };
  constructor(
    private peer: Peer,
    private remote: string,
  ) {
    peer.on('call', this.answer);
  }
  send(stream: MediaStream) {
    this.stop();
    this.out = this.peer.call(this.remote, stream);
  }
  stop() {
    this.out?.close();
    this.out = null;
  }
  replace(stream: MediaStream) {
    const track = stream.getAudioTracks()[0];
    const sender = this.out?.peerConnection
      ?.getSenders()
      .find((s) => s.track?.kind === 'audio');
    if (!track || !sender) return false;
    void sender.replaceTrack(track);
    return true;
  }
  dispose() {
    this.stop();
    this.heard?.close();
    this.heard = null;
    this.peer.off('call', this.answer);
  }
}
class PeerLink implements Link {
  readonly kind = 'p2p' as const;
  readonly voice: PeerVoice;
  onMessage: ((msg: Msg) => void) | null = null;
  onClose: (() => void) | null = null;
  constructor(
    private conn: DataConnection,
    peer: Peer,
  ) {
    this.voice = new PeerVoice(peer, conn.peer);
    conn.on('data', (data) => this.onMessage?.(data as Msg));
    conn.on('close', () => {
      this.voice.dispose();
      this.onClose?.();
    });
    conn.on('error', () => {
      this.voice.dispose();
      this.onClose?.();
    });
  }
  get open() {
    return this.conn.open;
  }
  send(msg: Msg) {
    if (this.conn.open) void this.conn.send(msg);
  }
  close() {
    this.voice.dispose();
    this.conn.close();
  }
}
// What a PeerJS error means for a person.
export function describeError(type: string | undefined): string {
  switch (type) {
    case 'peer-unavailable':
      return 'room:Кімнату не знайдено. Перевір код: його видно в господаря.';
    case 'network':
    case 'server-error':
    case 'socket-error':
    case 'socket-closed':
      return 'net:Немає зв’язку з сервером кімнат. Перевір інтернет і спробуй ще раз.';
    case 'webrtc':
    case 'browser-incompatible':
      return 'net:Цей браузер не вміє пряме з’єднання між пристроями.';
    default:
      return 'net:Не вдалося з’єднатися. Спробуй ще раз.';
  }
}
const FAILED =
  'net:Не вдалося з’єднатися ні напряму, ні через резервний канал. Перевір інтернет і код, спробуй іншу мережу або додай свій релей нижче.';
export interface Handle {
  close(): void;
}
async function peerClass(): Promise<typeof Peer> {
  const lib = await import('peerjs');
  return lib.Peer ?? (lib as unknown as { default: typeof Peer }).default;
}

// Opens a room: calls back with its code once the broker knows it, and with a
// link each time a guest connects (the room takes as many as MAX_LINKS; the
// session behind it gives out the seats and turns away the rest). The relay
// listens from the moment the room has a code.
export async function createRoom(
  on: {
    code: (code: string) => void;
    guest: (link: Link) => void;
    error: (why: string) => void;
  },
  // The code of a room that stood before (a raid being resumed): the guests
  // know it, so it is asked for again for a good while before a new one is made.
  wanted = '',
): Promise<Handle> {
  const PeerCtor = await peerClass();
  let peer: Peer | null = null;
  let closed = false;
  const connections = new Set<DataConnection>();
  let relay: RelayHandle | null = null;
  const taken = () => connections.size >= MAX_LINKS;
  const listen = (code: string) => {
    if (relay || closed) return;
    void listenRelay(code, {
      guest: (link) => {
        if (closed) return link.close();
        on.guest(link);
      },
    }).then((handle) => {
      if (closed) handle.close();
      else relay = handle;
    });
  };
  const attempt = async (tries: number) => {
    // The old name may still be held by the broker for a few seconds after the
    // page that had it was closed.
    const again = !!wanted && tries < RESUME_TRIES;
    const code = again ? wanted : makeCode();
    const name = await peerName(code);
    if (closed) return;
    const p = new PeerCtor(name, options());
    peer = p;
    // Without the PeerJS broker there are no direct connections, but the relay
    // can still carry a room.
    const offline = () => {
      p.destroy();
      if (closed) return;
      on.code(code);
      listen(code);
    };
    const timer = setTimeout(() => {
      if (!closed && !p.open) offline();
    }, OPEN_TIMEOUT);
    p.on('open', () => {
      clearTimeout(timer);
      on.code(code);
      listen(code);
    });
    // The broker lets go of a room's name when the connection to it drops (a
    // phone that slept, a tab in the background, a network hiccup), and then a
    // friend who types the code is told there is no such room. The room takes
    // its name back as soon as it can, for as long as it is open.
    let revive = 0;
    const keepName = () => {
      if (closed || p.destroyed || !p.disconnected) return;
      try {
        p.reconnect();
      } catch {
        // Tried again below.
      }
      revive = window.setTimeout(keepName, REVIVE_EVERY);
    };
    p.on('disconnected', () => {
      if (closed || !p.open) return;
      window.clearTimeout(revive);
      revive = window.setTimeout(keepName, 600);
    });
    const wake = () => {
      if (document.visibilityState === 'visible' && p.disconnected && !closed) {
        window.clearTimeout(revive);
        keepName();
      }
    };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    p.on('close', () => {
      window.clearTimeout(revive);
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
    });
    p.on('error', (e) => {
      clearTimeout(timer);
      if (closed) return;
      const type = (e as { type?: string }).type;
      if (type === 'unavailable-id' && again) {
        p.destroy();
        window.setTimeout(() => {
          if (!closed) void attempt(tries + 1);
        }, RESUME_EVERY);
      } else if (type === 'unavailable-id' && tries < RESUME_TRIES + 6) {
        p.destroy();
        void attempt(tries + 1);
      } else if (!p.open && type !== 'peer-unavailable') offline();
      // A lost connection to the broker is not the room's end: it is
      // taken back (above), and the relay carries the room meanwhile.
      else if (p.open && (type === 'network' || type === 'socket-closed' || type === 'socket-error' || type === 'server-error')) {
        if (p.disconnected) keepName();
      } else on.error(describeError(type));
    });
    p.on('connection', (conn) => {
      if (taken()) {
        // The room is full: say so and leave.
        conn.on('open', () => {
          void conn.send({ t: 'refuse', why: 'busy' } satisfies Msg);
          setTimeout(() => conn.close(), 300);
        });
        return;
      }
      connections.add(conn);
      conn.on('close', () => connections.delete(conn));
      conn.on('error', () => connections.delete(conn));
      conn.on('open', () => {
        if (!closed && connections.has(conn)) on.guest(new PeerLink(conn, p));
      });
    });
  };
  if (relayOnly()) {
    const code = makeCode();
    on.code(code);
    listen(code);
  } else void attempt(0);
  return {
    close() {
      closed = true;
      for (const conn of connections) conn.close();
      connections.clear();
      peer?.destroy();
      relay?.close();
    },
  };
}

// Joins the room with this code and calls back with the open link. The direct
// connection gets a few seconds, then the relay tries as well, and the first
// one to open is the link.
export async function joinRoom(
  code: string,
  on: {
    link: (link: Link) => void;
    error: (why: string) => void;
    note?: (text: string) => void;
  },
): Promise<Handle> {
  const direct = !relayOnly();
  const PeerCtor = direct ? await peerClass() : null;
  const peer = PeerCtor ? new PeerCtor(options()) : null;
  let finished = false,
    relay: RelayHandle | null = null,
    directDone = !direct,
    relayDone = false;
  let wait = 0;
  const end = () => {
    finished = true;
    clearTimeout(timer);
    clearTimeout(wait);
  };
  // The broker did not know the room: the relay still gets a short try.
  let notFound = false;
  const lose = (why: string) => {
    if (finished) return;
    end();
    on.error(notFound && why === FAILED ? describeError('peer-unavailable') : why);
    peer?.destroy();
    relay?.close();
  };
  const win = (link: Link) => {
    if (finished) return link.close();
    end();
    on.link(link);
    // The one that did not make it is let go.
    if (link.kind === 'relay') peer?.destroy();
    else relay?.close();
  };
  const startRelay = () => {
    if (relay || finished) return;
    on.note?.(
      notFound
        ? 'Кімнату не видно на сервері, шукаємо ще й резервним каналом…'
        : 'Пряме з’єднання не виходить, пробуємо резервний канал…',
    );
    relay = joinRelay(code, {
      link: win,
      busy: () => lose('busy'),
      fail: () => {
        relayDone = true;
        if (directDone) lose(FAILED);
      },
    });
  };
  const directFailed = () => {
    directDone = true;
    startRelay();
    if (relayDone) lose(FAILED);
  };
  let timer = setTimeout(() => lose(FAILED), JOIN_TIMEOUT);
  if (!peer) startRelay();
  else {
    const p = peer;
    wait = window.setTimeout(startRelay, DIRECT_WAIT);
    p.on('error', (e) => {
      const type = (e as { type?: string }).type;
      // The broker does not know the room: it may have lost the host's name
      // while the host is still there, so the relay gets a short try before the
      // answer is "not found".
      if (type === 'peer-unavailable') {
        notFound = true;
        clearTimeout(timer);
        timer = setTimeout(() => lose(FAILED), NOT_FOUND_WAIT);
        directFailed();
      } else directFailed();
    });
    p.on('open', () => {
      void peerName(code).then((name) => {
        if (finished) return;
        const conn = p.connect(name, { reliable: true, serialization: 'json' });
        conn.on('open', () => win(new PeerLink(conn, p)));
        conn.on('error', directFailed);
      });
    });
  }
  return {
    close() {
      finished = true;
      end();
      peer?.destroy();
      relay?.close();
    },
  };
}
