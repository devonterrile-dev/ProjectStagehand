/**
 * A browser's side of the live room (F3.3b, governance §13): it connects, asks to join the
 * campaign's session, and keeps what the server sends in a store the play page draws from.
 * Plain TypeScript, no React: the page only reads the store and calls the actions.
 *
 * The server is the only source of the stage. After every reconnect the browser joins again
 * and takes the stage it is given, so nothing here is ever trusted over a fresh answer.
 */
import {
  actionResultSchema,
  emotePlayedSchema,
  freeRollSchema,
  investigationDeniedSchema,
  joinResultSchema,
  liveStageSchema,
  PAINT_CHUNK_POINTS,
  PLAY_SOCKET,
  presenceSchema,
  sheetChangedSchema,
  type ActionResult,
  type AddObjectRequest,
  type BattleSize,
  type Emote,
  type EmotePlayed,
  type FreeDie,
  type FreeRoll,
  type InvestigationDenied,
  type RollCallRequest,
  type LiveStage,
  type ObjectChanges,
  type Presence,
  type SceneObjectKind,
  type Square,
  type Stroke,
} from '@stagehand/shared';
import { createStore, type StoreApi } from 'zustand/vanilla';

import { preloadImages } from './preload';
import { createPlaySocket, type PlaySocket } from './socket';
import { stageImageUrls } from './stage';
import {
  NO_STAGE,
  onCurtainClosed,
  onImagesReady,
  onStage,
  type StageView,
  type Transition,
} from './transition';

export type RoomPhase =
  /** No answer yet to a request to join. */
  | 'connecting'
  /** In the session: `stage` and `view` are set. */
  | 'joined'
  /** No session is running. The server says when one starts. */
  | 'waiting'
  /** The session has its 6 players already. */
  | 'full'
  /** The session this browser was in has ended. */
  | 'ended'
  /** Not a member of this campaign (any more). */
  | 'not-found'
  /** The Stagehand sign-in has run out. */
  | 'signed-out';

export interface RoomState {
  phase: RoomPhase;
  /** False while the connection is down. What was last shown stays on screen meanwhile. */
  connected: boolean;
  /** The stage as the server last sent it: what the GM's desk describes. */
  stage: LiveStage | null;
  /**
   * The stage as the theater draws it right now. It trails `stage` while the curtain closes
   * and the next scene's images load (`transition.ts`).
   */
  view: StageView | null;
  /** Everyone connected to the session. */
  presence: Presence;
  /**
   * The GM's moves not yet seen back from the server, by object (F3.4): the GM's theater and
   * desk show them at once, while the stage catches up.
   */
  pending: Readonly<Record<string, ObjectChanges>>;
  /**
   * The GM's battle token moves not yet seen back from the server (F5.5), by token: a square,
   * or null for beside the mat. Drawn at once, while the stage catches up.
   */
  pendingTokens: Readonly<Record<string, Square | null>>;
  /**
   * The GM's strokes of paint (F5.6) as drawn so far, by stroke, while the server catches up:
   * drawn at once, so the brush keeps up with the pointer.
   */
  pendingStrokes: Readonly<Record<string, Stroke>>;
  /**
   * Goes up each time the journal may have changed (F3.5b): the server said so
   * (`journal:changed`), or the browser (re)joined and may have missed it. The page reads the
   * journal again when it does.
   */
  journal: number;
  /**
   * Goes up each time a PC's sheet may have changed (F3.6): the server said so
   * (`sheet:changed`, with the PC in `sheetChanged`), or the browser (re)joined. The page reads
   * its own sheet again when it does.
   */
  sheet: number;
  /** The PC the server last said changed; null after a (re)join, which may have missed any. */
  sheetChanged: string | null;
  /** Goes up each time the session's log grew (F3.6, the GM only). The desk reads it again. */
  log: number;
  /**
   * The last emote played on each object (F3.7), by object id. A new play has a new id, which
   * is what makes the puppet play it; an id no longer on the stage is simply never drawn.
   */
  emotes: Readonly<Record<string, EmotePlayed>>;
  /** The last free roll that landed (F4.2), sent once; a private one reaches the GM only. */
  lastFreeRoll: FreeRoll | null;
  /**
   * The last request to investigate the GM denied (D-78), sent once to players, with a number
   * of its own so the same request denied twice still counts as new.
   */
  lastDenied: (InvestigationDenied & { seq: number }) | null;
}

export interface PlayRoom {
  store: StoreApi<RoomState>;
  /** Connects. Safe to call again after `close`. */
  open(): void;
  /** Disconnects and forgets everything. */
  close(): void;
  /** Asks to join again: for "Try again" when the session was full. */
  join(): void;
  /** GM only; the server refuses anyone else. */
  loadScene(sceneId: string): Promise<ActionResult>;
  setCurtain(open: boolean): Promise<ActionResult>;
  /** The control desk (F3.4). */
  addObject(request: AddObjectRequest): Promise<ActionResult>;
  /**
   * Moves an object or changes how it is drawn. Shown at once in `pending`; changes made in
   * quick succession (a drag, a slider) go to the server together, at most every
   * `MOVE_GAP_MS`, each answered with the result of the send that carried it.
   */
  moveObject(id: string, changes: ObjectChanges): Promise<ActionResult>;
  removeObject(id: string): Promise<ActionResult>;
  /** Shows or hides a prop, or raises or lowers a puppet. */
  setShown(object: { id: string; kind: SceneObjectKind }, shown: boolean): Promise<ActionResult>;
  /** Rolls, Hope and Fear (F3.6). GM only, except `makeRoll`, for a player's own PC. */
  callRolls(request: RollCallRequest): Promise<ActionResult>;
  cancelRoll(callId: string): Promise<ActionResult>;
  revealRoll(rollId: string): Promise<ActionResult>;
  makeRoll(callId: string, spendHope: boolean): Promise<ActionResult>;
  spendFear(amount: number, reason?: string): Promise<ActionResult>;
  setFear(fear: number): Promise<ActionResult>;
  setHope(characterId: string, hope: number): Promise<ActionResult>;
  /** The Rest switch (F4.7), GM only: while on, PCs swap domain cards free. */
  setRest(rest: boolean): Promise<ActionResult>;
  /** Plays or pauses the loaded transition scene's travel (F5.4), GM only. */
  setTravel(playing: boolean): Promise<ActionResult>;
  /** Battle mode (F5.5), GM only: lays out a mat, or rolls it up. */
  startBattle(size: BattleSize): Promise<ActionResult>;
  endBattle(): Promise<ActionResult>;
  /**
   * Puts a battle token on a square, or beside the mat with null (F5.5), GM only. Shown at once
   * in `pendingTokens`.
   */
  moveToken(id: string, square: Square | null): Promise<ActionResult>;
  /**
   * Paints on the mat (F5.6), GM only: adds points to a stroke, starting it the first time its id
   * is seen. Drawn at once in `pendingStrokes`; sent at most every `MOVE_GAP_MS`, in chunks of
   * up to `PAINT_CHUNK_POINTS`. Answered with the result of the send that carried the last point.
   */
  paint(stroke: StrokeBrush, points: readonly number[]): Promise<ActionResult>;
  /** Takes back the last stroke, or every one (F5.6), GM only. */
  undoPaint(): Promise<ActionResult>;
  clearPaint(): Promise<ActionResult>;
  /** Puppet motion (F3.7): the GM on any raised puppet, a player on their own PC's. */
  emote(objectId: string, emote: Emote): Promise<ActionResult>;
  /** The dice tray (F4.2): anyone at the table; only the GM privately. */
  freeRoll(die: FreeDie, count: number, hidden: boolean): Promise<ActionResult>;
  /**
   * Investigating a prop or item (D-78): a player asks; the GM allows (sharing its hidden
   * details with every player) or denies.
   */
  askInvestigation(recordId: string): Promise<ActionResult>;
  answerInvestigation(recordId: string, allow: boolean): Promise<ActionResult>;
  /** NPC takeover (F3.8), GM only: the GM's voice goes to a raised NPC puppet, or back. */
  takeOverNpc(objectId: string): Promise<ActionResult>;
  releaseNpc(): Promise<ActionResult>;
  /**
   * Whether this browser's person is talking (F3.7). Only changes are sent, at most one every
   * `SPEAKING_GAP_MS` (the latest wins), and again after every (re)join.
   */
  setSpeaking(speaking: boolean): void;
}

export interface RoomDeps {
  socket?: PlaySocket;
  preload?: (urls: readonly string[]) => Promise<void>;
}

/** How long the theater's curtain takes to close (`stage/Curtain.tsx`), with a little to spare. */
export const CURTAIN_CLOSE_MS = 1200;
/** How long to wait before asking again after a request went unanswered. */
export const RETRY_MS = 2000;

export const NO_ANSWER = "The server didn't answer. Try again.";

/**
 * The least time between two moves of one object sent to the server: a drag sends a few a
 * second, well inside what the live room lets one connection send (60 in 10 seconds).
 */
export const MOVE_GAP_MS = 300;

/**
 * The least time between two changes of "talking" sent to the server (F3.7): even someone
 * mashing the talk key stays well inside what the live room lets one connection send.
 */
export const SPEAKING_GAP_MS = 300;

const INITIAL: RoomState = {
  phase: 'connecting',
  connected: false,
  stage: null,
  view: null,
  presence: [],
  pending: {},
  pendingTokens: {},
  pendingStrokes: {},
  journal: 0,
  sheet: 0,
  sheetChanged: null,
  log: 0,
  emotes: {},
  lastFreeRoll: null,
  lastDenied: null,
};

/** Whether the stage already shows every change in `changes`, or no longer has the object. */
function showsChanges(stage: LiveStage, id: string, changes: ObjectChanges): boolean {
  const object = stage.objects.find((candidate) => candidate.id === id);
  if (object === undefined) return true;
  const fields: Readonly<Record<string, unknown>> = object;
  return Object.entries(changes).every(([key, value]) => fields[key] === value);
}

/** Whether the stage already has a battle token where `square` puts it, or no longer has it. */
function showsToken(stage: LiveStage, id: string, square: Square | null): boolean {
  const token = stage.battle?.tokens.find((candidate) => candidate.id === id);
  if (token === undefined) return true;
  return token.square?.column === square?.column && token.square?.row === square?.row;
}

/** A stroke's id and brush (F5.6): everything of it but its points. */
export type StrokeBrush = Omit<Stroke, 'points'>;

/** Whether the stage already has every point of a stroke, or no battle to paint on. */
function showsStroke(stage: LiveStage, stroke: Stroke): boolean {
  if (stage.battle === null) return true;
  const shown = stage.battle.strokes.find((candidate) => candidate.id === stroke.id);
  return shown !== undefined && shown.points.length >= stroke.points.length;
}

/** One stroke's points on their way (F5.6): what waits, who waits, and the send in hand. */
interface StrokeSends {
  brush: StrokeBrush;
  queued: number[];
  waiters: ((result: ActionResult) => void)[];
  busy: boolean;
  timer: number | null;
}

/** Bringing an object into sight or out of it: a prop is shown or hidden, a puppet raised or lowered. */
const SHOWN_EVENTS = {
  prop: { on: PLAY_SOCKET.showProp, off: PLAY_SOCKET.hideProp },
  puppet: { on: PLAY_SOCKET.raisePuppet, off: PLAY_SOCKET.lowerPuppet },
} as const;

/** One object's moves: what waits to be sent, who waits for an answer, and the send in hand. */
interface Moves {
  queued: ObjectChanges | null;
  waiters: ((result: ActionResult) => void)[];
  busy: boolean;
  timer: number | null;
}

export function createPlayRoom(campaignId: string, deps: RoomDeps = {}): PlayRoom {
  const socket = deps.socket ?? createPlaySocket();
  const preload = deps.preload ?? preloadImages;
  const store = createStore<RoomState>(() => INITIAL);

  let isOpen = false;
  let transition: Transition = NO_STAGE;
  let curtainTimer: number | null = null;
  /** The stage whose images are loading; a newer one replaces it. */
  let loadingFor: LiveStage | null = null;
  /** Counts requests to join: only the newest one's answer is used. */
  let joinAttempt = 0;
  let retryTimer: number | null = null;

  /** Talking (F3.7): what the person is doing, what the server was last told, and when. */
  let speakingWanted = false;
  let speakingSent = false;
  let speakingSentAt = Number.NEGATIVE_INFINITY;
  let speakingTimer: number | null = null;

  /** Tells the server whether the person is talking, if that changed, after the gap. */
  function sendSpeaking(): void {
    if (speakingTimer !== null || speakingWanted === speakingSent) return;
    const { phase, connected } = store.getState();
    if (!isOpen || !connected || phase !== 'joined') return;
    const wait = SPEAKING_GAP_MS - (Date.now() - speakingSentAt);
    if (wait > 0) {
      speakingTimer = window.setTimeout(() => {
        speakingTimer = null;
        sendSpeaking();
      }, wait);
      return;
    }
    speakingSent = speakingWanted;
    speakingSentAt = Date.now();
    socket.emit(PLAY_SOCKET.speaking, { speaking: speakingSent });
  }

  /** The server forgets who is talking when a connection leaves its seat. */
  function forgetSpeaking(): void {
    if (speakingTimer !== null) window.clearTimeout(speakingTimer);
    speakingTimer = null;
    speakingSent = false;
  }

  function clearRetry(): void {
    if (retryTimer !== null) window.clearTimeout(retryTimer);
    retryTimer = null;
  }

  /** Takes a step of the scene change, and starts whatever wait that step needs. */
  function show(next: Transition): void {
    transition = next;
    store.setState({ view: next.view });

    if (next.step === 'closing') {
      curtainTimer ??= window.setTimeout(() => {
        curtainTimer = null;
        show(onCurtainClosed(transition));
      }, CURTAIN_CLOSE_MS);
      return;
    }
    if (next.step === 'loading' && loadingFor !== next.next) {
      const target = next.next;
      loadingFor = target;
      void preload(stageImageUrls(campaignId, target)).then(() => {
        // A newer stage arrived meanwhile: its own images are the ones to wait for.
        if (loadingFor !== target) return;
        loadingFor = null;
        show(onImagesReady(transition));
      });
    }
  }

  const moves = new Map<string, Moves>();

  /** Drops from `pending` what the stage now shows, unless more of it is still on its way. */
  function settle(stage: LiveStage): void {
    const { pending } = store.getState();
    const left = Object.fromEntries(
      Object.entries(pending).filter(([id, changes]) => {
        const move = moves.get(id);
        const inFlight = move !== undefined && (move.busy || move.queued !== null);
        return inFlight || !showsChanges(stage, id, changes);
      }),
    );
    if (Object.keys(left).length !== Object.keys(pending).length) store.setState({ pending: left });
  }

  /** Token moves on their way to the server (F5.5), by token: the newest send for each. */
  const tokenSends = new Map<string, number>();
  let tokenSendCount = 0;

  /** Drops from `pendingTokens` what the stage now shows, unless a later move is on its way. */
  function settleTokens(stage: LiveStage): void {
    const { pendingTokens } = store.getState();
    const left = Object.fromEntries(
      Object.entries(pendingTokens).filter(
        ([id, square]) => tokenSends.has(id) || !showsToken(stage, id, square),
      ),
    );
    if (Object.keys(left).length !== Object.keys(pendingTokens).length) {
      store.setState({ pendingTokens: left });
    }
  }

  function moveToken(id: string, square: Square | null): Promise<ActionResult> {
    const { pendingTokens } = store.getState();
    store.setState({ pendingTokens: { ...pendingTokens, [id]: square } });
    tokenSendCount += 1;
    const send = tokenSendCount;
    tokenSends.set(id, send);
    return act(PLAY_SOCKET.moveToken, { id, square }).then((result) => {
      // A later move of the same token is the one to wait for.
      if (tokenSends.get(id) !== send) return result;
      tokenSends.delete(id);
      const { stage, pendingTokens: now } = store.getState();
      // Refused, or already shown: the server's stage is the one to draw.
      if (!result.ok || (stage !== null && showsToken(stage, id, square))) {
        store.setState({
          pendingTokens: Object.fromEntries(Object.entries(now).filter(([key]) => key !== id)),
        });
      }
      return result;
    });
  }

  /** Strokes of paint on their way (F5.6), by stroke. */
  const strokeSends = new Map<string, StrokeSends>();

  /** Drops from `pendingStrokes` what the stage now has, unless more of it is on its way. */
  function settleStrokes(stage: LiveStage): void {
    const { pendingStrokes } = store.getState();
    const left = Object.fromEntries(
      Object.entries(pendingStrokes).filter(
        ([id, stroke]) => strokeSends.has(id) || !showsStroke(stage, stroke),
      ),
    );
    if (Object.keys(left).length !== Object.keys(pendingStrokes).length) {
      store.setState({ pendingStrokes: left });
    }
  }

  function dropStroke(id: string): void {
    const { pendingStrokes } = store.getState();
    store.setState({
      pendingStrokes: Object.fromEntries(
        Object.entries(pendingStrokes).filter(([key]) => key !== id),
      ),
    });
  }

  /** Sends the next chunk of a stroke; whatever is queued meanwhile follows after the gap. */
  function flushStroke(id: string): void {
    const send = strokeSends.get(id);
    if (send === undefined || send.busy || send.queued.length === 0) return;
    const points = send.queued.slice(0, 2 * PAINT_CHUNK_POINTS);
    send.queued = send.queued.slice(points.length);
    // The last chunk answers everyone waiting; earlier ones answer no one.
    const waiters = send.queued.length === 0 ? send.waiters : [];
    if (send.queued.length === 0) send.waiters = [];
    send.busy = true;
    const sentAt = Date.now();
    const { color, ...brush } = send.brush;
    void act(PLAY_SOCKET.paintStroke, {
      ...brush,
      ...(color === null ? {} : { color }),
      points,
    }).then((result) => {
      // Forgotten meanwhile: out of the session.
      if (strokeSends.get(id) !== send) return;
      send.busy = false;
      if (!result.ok) {
        // Refused: the rest of the stroke would be too.
        for (const waiter of [...waiters, ...send.waiters]) waiter(result);
        strokeSends.delete(id);
        dropStroke(id);
        return;
      }
      for (const waiter of waiters) waiter(result);
      if (send.queued.length > 0) {
        send.timer = window.setTimeout(
          () => {
            send.timer = null;
            flushStroke(id);
          },
          Math.max(0, MOVE_GAP_MS - (Date.now() - sentAt)),
        );
        return;
      }
      strokeSends.delete(id);
      const { stage, pendingStrokes } = store.getState();
      const drawn = pendingStrokes[id];
      if (stage !== null && drawn !== undefined && showsStroke(stage, drawn)) dropStroke(id);
    });
  }

  function paint(brush: StrokeBrush, points: readonly number[]): Promise<ActionResult> {
    const { pendingStrokes, stage } = store.getState();
    // A stroke already caught up with goes on from the stage's copy, never from nothing: the
    // drawn copy is the whole stroke so far, or it would draw as a stub until the stage caught up.
    const drawn = pendingStrokes[brush.id] ??
      stage?.battle?.strokes.find((stroke) => stroke.id === brush.id) ?? { ...brush, points: [] };
    store.setState({
      pendingStrokes: {
        ...pendingStrokes,
        [brush.id]: { ...drawn, points: [...drawn.points, ...points] },
      },
    });
    let send = strokeSends.get(brush.id);
    if (send === undefined) {
      send = { brush, queued: [], waiters: [], busy: false, timer: null };
      strokeSends.set(brush.id, send);
    }
    const current = send;
    current.queued.push(...points);
    const answered = new Promise<ActionResult>((resolve) => {
      current.waiters.push(resolve);
    });
    if (!current.busy && current.timer === null) flushStroke(brush.id);
    return answered;
  }

  function receive(stage: LiveStage): void {
    store.setState({ stage });
    settle(stage);
    settleTokens(stage);
    settleStrokes(stage);
    show(onStage(transition, stage));
  }

  function forgetMoves(): void {
    for (const move of moves.values()) {
      if (move.timer !== null) window.clearTimeout(move.timer);
      for (const waiter of move.waiters) waiter({ ok: false, message: NO_ANSWER });
    }
    moves.clear();
    tokenSends.clear();
    for (const send of strokeSends.values()) {
      if (send.timer !== null) window.clearTimeout(send.timer);
      for (const waiter of send.waiters) waiter({ ok: false, message: NO_ANSWER });
    }
    strokeSends.clear();
    store.setState({ pending: {}, pendingTokens: {}, pendingStrokes: {} });
  }

  /** Sends an object's queued moves; whatever is queued meanwhile follows after the gap. */
  function flush(id: string): void {
    const move = moves.get(id);
    if (move?.queued == null || move.busy) return;
    const changes = move.queued;
    const waiters = move.waiters;
    move.queued = null;
    move.waiters = [];
    move.busy = true;
    const sentAt = Date.now();
    void act(PLAY_SOCKET.moveObject, { id, ...changes }).then((result) => {
      // Forgotten meanwhile: out of the session.
      if (moves.get(id) !== move) return;
      move.busy = false;
      for (const waiter of waiters) waiter(result);
      if (move.queued !== null) {
        move.timer = window.setTimeout(
          () => {
            move.timer = null;
            flush(id);
          },
          Math.max(0, MOVE_GAP_MS - (Date.now() - sentAt)),
        );
        return;
      }
      moves.delete(id);
      const { stage, pending } = store.getState();
      // Refused, or already shown: the server's stage is the one to draw.
      if (!result.ok || (stage !== null && showsChanges(stage, id, pending[id] ?? {}))) {
        store.setState({
          pending: Object.fromEntries(Object.entries(pending).filter(([key]) => key !== id)),
        });
      }
    });
  }

  function moveObject(id: string, changes: ObjectChanges): Promise<ActionResult> {
    const { pending } = store.getState();
    store.setState({ pending: { ...pending, [id]: { ...pending[id], ...changes } } });
    let move = moves.get(id);
    if (move === undefined) {
      move = { queued: null, waiters: [], busy: false, timer: null };
      moves.set(id, move);
    }
    const current = move;
    current.queued = { ...current.queued, ...changes };
    const answered = new Promise<ActionResult>((resolve) => {
      current.waiters.push(resolve);
    });
    if (!current.busy && current.timer === null) flush(id);
    return answered;
  }

  /** Empties the theater: out of the session, for whatever reason. */
  function forgetStage(): void {
    if (curtainTimer !== null) window.clearTimeout(curtainTimer);
    curtainTimer = null;
    loadingFor = null;
    transition = NO_STAGE;
    forgetMoves();
    forgetSpeaking();
    store.setState({
      stage: null,
      view: null,
      presence: [],
      emotes: {},
      lastFreeRoll: null,
      lastDenied: null,
    });
  }

  function retryJoinLater(): void {
    clearRetry();
    if (!isOpen || !store.getState().connected) return;
    retryTimer = window.setTimeout(join, RETRY_MS);
  }

  function join(): void {
    clearRetry();
    joinAttempt += 1;
    const attempt = joinAttempt;
    socket.request(PLAY_SOCKET.join, { campaignId }).then(
      (answer) => {
        if (attempt !== joinAttempt || !isOpen) return;
        const parsed = joinResultSchema.safeParse(answer);
        if (!parsed.success) {
          retryJoinLater();
          return;
        }
        const result = parsed.data;
        if (result.status === 'joined') {
          const before = store.getState();
          store.setState({
            phase: 'joined',
            presence: result.presence,
            journal: before.journal + 1,
            sheet: before.sheet + 1,
            sheetChanged: null,
            log: before.log + 1,
          });
          receive(result.stage);
          // A new seat starts not talking: say so again if the person is.
          forgetSpeaking();
          sendSpeaking();
          return;
        }
        const wasEnded = store.getState().phase === 'ended';
        forgetStage();
        store.setState({
          phase: result.status === 'no-session' ? (wasEnded ? 'ended' : 'waiting') : result.status,
        });
      },
      () => {
        if (attempt === joinAttempt) retryJoinLater();
      },
    );
  }

  /** The server closed the connection, or refused it for now: try again shortly. */
  function reconnectLater(): void {
    clearRetry();
    if (!isOpen) return;
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      if (isOpen) socket.connect();
    }, RETRY_MS);
  }

  socket.on('connect', () => {
    if (!isOpen) return;
    store.setState({ connected: true });
    join();
  });

  socket.on('disconnect', (reason) => {
    if (!isOpen) return;
    // An answer to a join sent before the drop is no longer worth anything.
    joinAttempt += 1;
    clearRetry();
    forgetSpeaking();
    store.setState({ connected: false });
    // Socket.IO reconnects by itself, except after the server hung up on purpose (a removed
    // member). Coming back then gets a plain answer from `join`.
    if (reason === 'io server disconnect') reconnectLater();
  });

  socket.on('connect_error', (error) => {
    if (!isOpen) return;
    store.setState({ connected: false });
    if (socket.retrying()) return;
    if (error instanceof Error && error.message === 'unauthorized') {
      forgetStage();
      store.setState({ phase: 'signed-out' });
      return;
    }
    reconnectLater();
  });

  socket.on(PLAY_SOCKET.stage, (payload) => {
    const parsed = liveStageSchema.safeParse(payload);
    if (!isOpen || !parsed.success || store.getState().phase !== 'joined') return;
    receive(parsed.data);
  });

  socket.on(PLAY_SOCKET.presence, (payload) => {
    const parsed = presenceSchema.safeParse(payload);
    if (!isOpen || !parsed.success || store.getState().phase !== 'joined') return;
    store.setState({ presence: parsed.data });
  });

  socket.on(PLAY_SOCKET.journalChanged, () => {
    if (!isOpen || store.getState().phase !== 'joined') return;
    store.setState({ journal: store.getState().journal + 1 });
  });

  socket.on(PLAY_SOCKET.sheetChanged, (payload) => {
    const parsed = sheetChangedSchema.safeParse(payload);
    if (!isOpen || !parsed.success || store.getState().phase !== 'joined') return;
    store.setState({
      sheet: store.getState().sheet + 1,
      sheetChanged: parsed.data.characterId,
    });
  });

  socket.on(PLAY_SOCKET.logChanged, () => {
    if (!isOpen || store.getState().phase !== 'joined') return;
    store.setState({ log: store.getState().log + 1 });
  });

  socket.on(PLAY_SOCKET.emote, (payload) => {
    const parsed = emotePlayedSchema.safeParse(payload);
    if (!isOpen || !parsed.success || store.getState().phase !== 'joined') return;
    const played = parsed.data;
    store.setState({ emotes: { ...store.getState().emotes, [played.objectId]: played } });
  });

  socket.on(PLAY_SOCKET.freeRoll, (payload) => {
    const parsed = freeRollSchema.safeParse(payload);
    if (!isOpen || !parsed.success || store.getState().phase !== 'joined') return;
    store.setState({ lastFreeRoll: parsed.data });
  });

  socket.on(PLAY_SOCKET.investigationDenied, (payload) => {
    const parsed = investigationDeniedSchema.safeParse(payload);
    if (!isOpen || !parsed.success || store.getState().phase !== 'joined') return;
    const seq = (store.getState().lastDenied?.seq ?? 0) + 1;
    store.setState({ lastDenied: { ...parsed.data, seq } });
  });

  socket.on(PLAY_SOCKET.started, () => {
    if (isOpen) join();
  });

  socket.on(PLAY_SOCKET.ended, () => {
    if (!isOpen) return;
    joinAttempt += 1;
    forgetStage();
    store.setState({ phase: 'ended' });
  });

  async function act(event: string, payload?: unknown): Promise<ActionResult> {
    try {
      const parsed = actionResultSchema.safeParse(await socket.request(event, payload));
      if (parsed.success) return parsed.data;
    } catch {
      // No answer in time: said below.
    }
    return { ok: false, message: NO_ANSWER };
  }

  return {
    store,
    open() {
      if (isOpen) return;
      isOpen = true;
      socket.connect();
    },
    close() {
      if (speakingSent) socket.emit(PLAY_SOCKET.speaking, { speaking: false });
      speakingWanted = false;
      isOpen = false;
      joinAttempt += 1;
      clearRetry();
      forgetStage();
      store.setState(INITIAL);
      socket.disconnect();
    },
    join() {
      if (isOpen && store.getState().connected) join();
    },
    loadScene: (sceneId) => act(PLAY_SOCKET.loadScene, { sceneId }),
    setCurtain: (open) => act(open ? PLAY_SOCKET.openCurtain : PLAY_SOCKET.closeCurtain),
    addObject: (request) => act(PLAY_SOCKET.addObject, request),
    moveObject,
    removeObject: (id) => act(PLAY_SOCKET.removeObject, { id }),
    setShown: ({ id, kind }, shown) => act(SHOWN_EVENTS[kind][shown ? 'on' : 'off'], { id }),
    callRolls: (request) => act(PLAY_SOCKET.callRoll, request),
    cancelRoll: (callId) => act(PLAY_SOCKET.cancelRoll, { callId }),
    revealRoll: (rollId) => act(PLAY_SOCKET.revealRoll, { rollId }),
    makeRoll: (callId, spendHope) => act(PLAY_SOCKET.makeRoll, { callId, spendHope }),
    spendFear: (amount, reason) =>
      act(PLAY_SOCKET.spendFear, reason === undefined ? { amount } : { amount, reason }),
    setFear: (fear) => act(PLAY_SOCKET.setFear, { fear }),
    setHope: (characterId, hope) => act(PLAY_SOCKET.setHope, { characterId, hope }),
    setRest: (rest) => act(PLAY_SOCKET.setRest, { rest }),
    setTravel: (playing) => act(playing ? PLAY_SOCKET.playTravel : PLAY_SOCKET.pauseTravel),
    startBattle: (size) => act(PLAY_SOCKET.startBattle, { size }),
    endBattle: () => act(PLAY_SOCKET.endBattle, {}),
    moveToken,
    paint,
    undoPaint: () => act(PLAY_SOCKET.undoStroke, {}),
    clearPaint: () => act(PLAY_SOCKET.clearPaint, {}),
    emote: (objectId, emote) => act(PLAY_SOCKET.emote, { id: objectId, emote }),
    freeRoll: (die, count, hidden) => act(PLAY_SOCKET.freeRoll, { die, count, private: hidden }),
    askInvestigation: (recordId) => act(PLAY_SOCKET.askInvestigation, { recordId }),
    answerInvestigation: (recordId, allow) =>
      act(allow ? PLAY_SOCKET.allowInvestigation : PLAY_SOCKET.denyInvestigation, { recordId }),
    takeOverNpc: (objectId) => act(PLAY_SOCKET.takeOverNpc, { id: objectId }),
    releaseNpc: () => act(PLAY_SOCKET.releaseNpc, {}),
    setSpeaking(speaking) {
      speakingWanted = speaking;
      sendSpeaking();
    },
  };
}
