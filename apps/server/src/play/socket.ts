/**
 * The live room (F3.3b, governance §13, D-50): the Socket.IO namespace a session is played in.
 * The messages are described with `PLAY_SOCKET` in the shared package.
 *
 * - A connection needs a Stagehand session cookie; it carries that user from then on.
 * - A browser joins one campaign's session at a time. Membership is checked at every join and
 *   the role at every GM action, from the database, never from what the browser says (§14).
 * - The stage is always read from the database (`stagesOf`), so what is sent after a change is
 *   what a browser joining a moment later would get, and a restart of this process loses
 *   nothing. Who is connected is the only state kept here (`PlayHub`).
 * - Rolls (F3.6): the GM calls them and corrects Hope and Fear; a player rolls only the call for
 *   their own PC, and the dice are rolled here (`rollDie`), never in a browser (§9).
 * - Everything sent about one campaign goes out in turn (`inTurn`): a join's snapshot and the
 *   broadcasts around it can't overtake each other, so nobody is left holding an older stage.
 * - Free rolls (F4.2): rolled here like action rolls (`rollAny`), logged, and sent once, to the
 *   GM only when private. They change nothing on the stage.
 * - Puppet motion (F3.7): an emote is sent once to everyone and never stored; who is talking is
 *   kept with presence, in memory, and never touches the database.
 * - NPC takeover (F3.8, D-56): the NPC puppet the GM voices is kept in memory too, and travels
 *   with presence. A stage that no longer has it raised gives the GM's voice back.
 * - Investigating (D-78): a player's request waits in the database and rides on the stage; a
 *   denial is sent once to players, so the asker is told.
 */
import {
  actionResultSchema,
  addObjectRequestSchema,
  cancelRollRequestSchema,
  emoteRequestSchema,
  endBattleRequestSchema,
  moveTokenRequestSchema,
  paintRequestSchema,
  paintStrokeRequestSchema,
  startBattleRequestSchema,
  freeRollRequestSchema,
  investigationDeniedSchema,
  investigationRequestSchema,
  joinRequestSchema,
  joinResultSchema,
  loadSceneRequestSchema,
  makeRollRequestSchema,
  moveObjectRequestSchema,
  objectRequestSchema,
  passEndsAt,
  PLAY_SOCKET,
  releaseRequestSchema,
  revealRollRequestSchema,
  rollCallRequestSchema,
  setFearRequestSchema,
  setHopeRequestSchema,
  setRestRequestSchema,
  speakingRequestSchema,
  spendFearRequestSchema,
  type ActionResult,
  type EmotePlayed,
  type CampaignRole,
  type GmStage,
  type JoinResult,
} from '@stagehand/shared';
import { fromNodeHeaders } from 'better-auth/node';
import { randomInt, randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import type { DefaultEventsMap, Namespace, Server, Socket } from 'socket.io';
import type { z } from 'zod';

import type { Auth } from '../auth/auth';
import { checkEmote, checkTakeover, NO_NPC } from '../campaigns/emotes';
import { makeFreeRoll, type RollAny } from '../campaigns/free-rolls';
import { answerInvestigation, askInvestigation } from '../campaigns/investigations';
import { presenceMemberOf } from '../campaigns/members';
import {
  addLiveObject,
  clearPaint,
  endBattle,
  loadSceneLive,
  moveLiveObject,
  moveToken,
  paintStroke,
  startBattle,
  removeLiveObject,
  setCurtain,
  setLiveObjectShown,
  setTravelPlaying,
  settlePasses,
  stagesOf,
  undoStroke,
} from '../campaigns/play-sessions';
import {
  callRolls,
  cancelRollCall,
  makeRoll,
  revealRoll,
  setFearLive,
  setHopeLive,
  setRestLive,
  spendFearLive,
  type RollDie,
} from '../campaigns/rolls';
import { loadCampaignScope, type CampaignScope } from '../campaigns/scope';
import type { Database } from '../db/client';
import { httpError, reportError } from '../http/errors';

import { PlayHub } from './hub';

/** What the rest of the server tells the live room. Each returns at once. */
export interface PlayLive {
  /** A session began: members waiting on the play page are told, and join. */
  sessionStarted(campaignId: string): void;
  /** The session ended: everyone in it is told, and goes back to waiting. */
  sessionEnded(campaignId: string): void;
  /** Someone left the campaign or was removed: their connections to it are dropped. */
  memberRemoved(campaignId: string, userId: string): void;
  /**
   * Something the stage shows changed outside the live room, such as a record revealed from its
   * page: everyone in the session gets the stage again.
   */
  stageChanged(scope: CampaignScope): void;
  /**
   * Something in the journal changed (F3.5): a reveal, a note, an entry, a revealed record's
   * text. Everyone in the session is told, and reads it again.
   */
  journalChanged(campaignId: string): void;
  /** A PC's sheet changed (F3.6), such as the GM's edit on the site: its player reads it again. */
  sheetChanged(campaignId: string, characterId: string): void;
  /** The session's log grew outside the live room (a reveal from a record's page, F3.6). */
  logChanged(campaignId: string): void;
}

export interface PlaySocketDeps {
  auth: Auth;
  db: Database;
  log: FastifyBaseLogger;
  /** Rolls one d12 for a roll (F3.6): a secure random 1 to 12 unless a test passes its own. */
  rollDie?: RollDie;
  /** Rolls one die of a free roll (F4.2): a secure random 1 to `sides` unless a test passes its own. */
  rollAny?: RollAny;
  /** The time, in milliseconds, for a transition scene's travel clock (F5.4); tests pass their own. */
  now?: () => number;
}

/** What an action did beyond the stage, for the room to pass on (F3.6). */
interface Effects {
  /** It wrote to the session's log: the GM's desk reads the log again. */
  logged?: boolean;
  /** PCs whose sheets changed: their players read them again. */
  sheets?: readonly string[];
  /** False: nothing on the stage changed (an emote, F3.7), so it isn't sent again. */
  stage?: false;
  /** What players read in the journal changed (hidden details shared, D-78): they read it again. */
  journal?: boolean;
}

/** Who may take an action: the GM, a player, or either (an emote, F3.7). */
type ActionRole = CampaignRole | 'either';

/** A secure d12. */
const secureDie: RollDie = () => randomInt(1, 13);
/** A secure die of any size. */
const secureAny: RollAny = (sides) => randomInt(1, sides + 1);

interface SocketData {
  userId: string;
  /** The session this connection is in. */
  seat: { campaignId: string; role: CampaignRole } | null;
  /** The campaign whose session this connection is waiting for (none running, or full). */
  waiting: string | null;
  /** When this connection last asked for an emote (F3.7), for `EMOTE_GAP_MS`. */
  lastEmoteAt: number;
  /** When this connection last made a free roll (F4.2), for `FREE_ROLL_GAP_MS`. */
  lastFreeRollAt: number;
  /** When this connection last asked to investigate (D-78), for `INVESTIGATE_GAP_MS`. */
  lastInvestigateAt: number;
}

type PlayNamespace = Namespace<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, SocketData>;
type PlaySocket = Socket<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, SocketData>;

const room = {
  gm: (campaignId: string) => `play:${campaignId}:gm`,
  player: (campaignId: string) => `play:${campaignId}:player`,
  waiting: (campaignId: string) => `play:${campaignId}:waiting`,
};

/**
 * Most messages one connection may send in a stretch of time. Running a session takes a
 * handful a minute; anything near this is a broken or hostile page, and is disconnected.
 */
export const EVENT_BUDGET = { events: 60, perMs: 10_000 } as const;

/**
 * The shortest wait between two emotes from one connection (F3.7). An emote takes a second or
 * so to play; faster than this is a page gone wrong, and is refused rather than disconnected.
 */
export const EMOTE_GAP_MS = 800;
/** The shortest wait between two free rolls from one connection (F4.2). */
export const FREE_ROLL_GAP_MS = 1000;
/** The shortest wait between two requests to investigate from one connection (D-78). */
export const INVESTIGATE_GAP_MS = 2000;
const TOO_QUICK = 'Too quick: wait a moment';

/**
 * How long after a pass should end the live room writes it (F5.4): a little later, so the clock
 * has surely passed it. Browsers draw the pass ending on their own clock meanwhile.
 */
export const PASS_SETTLE_SLACK_MS = 50;

const ONLY_GM = 'Only the GM can do that';
const ONLY_PLAYERS = 'Only players can do that';
const NOT_JOINED = 'Join the session first';
const NOT_ON_STAGE = 'Choose something on the stage';

export function registerPlaySocket(io: Server, deps: PlaySocketDeps): PlayLive {
  const { auth, db, log } = deps;
  const rollDie = deps.rollDie ?? secureDie;
  const rollAny = deps.rollAny ?? secureAny;
  const now = deps.now ?? Date.now;
  const nsp = io.of(PLAY_SOCKET.namespace) as PlayNamespace;
  const hub = new PlayHub();

  /** Logged by kind only: an error's own words could quote campaign text (§14). */
  function logFault(error: unknown, what: string): void {
    log.error({ err: reportError(error).log }, what);
  }

  /** The last thing queued for each campaign. */
  const turns = new Map<string, Promise<void>>();

  /** Runs `work` after everything already queued for the campaign. Never rejects. */
  function inTurn(
    campaignId: string,
    what: string,
    work: () => Promise<void> | void,
  ): Promise<void> {
    const turn = (turns.get(campaignId) ?? Promise.resolve())
      .then(work)
      .catch((error: unknown) => {
        logFault(error, what);
      })
      .finally(() => {
        if (turns.get(campaignId) === turn) turns.delete(campaignId);
      });
    turns.set(campaignId, turn);
    return turn;
  }

  /**
   * Runs `work` in turn, like `inTurn`, and answers with what it gives or throws: for an action
   * whose check and change must not be overtaken by a stage change.
   */
  function queued<T>(campaignId: string, what: string, work: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      void inTurn(campaignId, what, () => work().then(resolve, reject));
    });
  }

  function sendPresence(campaignId: string): void {
    nsp
      .to(room.gm(campaignId))
      .to(room.player(campaignId))
      .emit(PLAY_SOCKET.presence, hub.presence(campaignId));
  }

  /** Campaign id → the timer for the next pass to end in its transition scene (F5.4). */
  const passTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function clearPassTimer(campaignId: string): void {
    const timer = passTimers.get(campaignId);
    if (timer === undefined) return;
    clearTimeout(timer);
    passTimers.delete(campaignId);
  }

  /**
   * Sets the timer for the next pass to end (F5.4), from the stage just sent: while the travel
   * plays, the earliest end among the objects passing by. When it fires, the finished passes are
   * written and the stage is sent again, which sets the timer for the one after.
   */
  function schedulePasses(scope: CampaignScope, gm: GmStage): void {
    clearPassTimer(scope.campaignId);
    if (gm.travel?.playing !== true) return;
    const at = now();
    const clock = { distance: gm.travel.distance, since: at };
    const ends = gm.objects.flatMap((object) =>
      object.passFrom === null ? [] : [passEndsAt(object.passFrom, clock, at) ?? at],
    );
    if (ends.length === 0) return;
    const wait = Math.max(0, Math.min(...ends) - at) + PASS_SETTLE_SLACK_MS;
    const timer = setTimeout(() => {
      passTimers.delete(scope.campaignId);
      void inTurn(scope.campaignId, 'passing by failed', async () => {
        await settlePasses(db, scope, now());
      }).then(() => sendStage(scope));
    }, wait);
    timer.unref();
    passTimers.set(scope.campaignId, timer);
  }

  /** Sends each role its view of the stage as it is now. */
  function sendStage(scope: CampaignScope): Promise<void> {
    return inTurn(scope.campaignId, 'live stage broadcast failed', async () => {
      const stages = await stagesOf(db, scope, now());
      if (stages === null) {
        clearPassTimer(scope.campaignId);
        return;
      }
      nsp.to(room.gm(scope.campaignId)).emit(PLAY_SOCKET.stage, stages.gm);
      nsp.to(room.player(scope.campaignId)).emit(PLAY_SOCKET.stage, stages.player);
      schedulePasses(scope, stages.gm);

      // The NPC the GM voices left the stage, or went below (F3.8): the voice goes back.
      const voicing = hub.voicing(scope.campaignId);
      const stillUp = stages.gm.objects.some(
        (object) => object.id === voicing && object.kind === 'puppet' && object.shown,
      );
      if (voicing !== null && !stillUp && hub.setVoicing(scope.campaignId, null)) {
        sendPresence(scope.campaignId);
      }
    });
  }

  /** Tells everyone in the session that the journal changed (F3.5), so it is read again. */
  function sendJournalChanged(campaignId: string): void {
    nsp.to(room.gm(campaignId)).to(room.player(campaignId)).emit(PLAY_SOCKET.journalChanged);
  }

  /** Tells everyone in the session that a PC's sheet changed (F3.6). */
  function sendSheetChanged(campaignId: string, characterId: string): void {
    nsp
      .to(room.gm(campaignId))
      .to(room.player(campaignId))
      .emit(PLAY_SOCKET.sheetChanged, { characterId });
  }

  /** Tells the GM the session's log grew (F3.6). */
  function sendLogChanged(campaignId: string): void {
    nsp.to(room.gm(campaignId)).emit(PLAY_SOCKET.logChanged);
  }

  /** Takes a connection out of whatever session or wait it is in. */
  function vacate(socket: PlaySocket): void {
    const { seat, waiting, userId } = socket.data;
    if (waiting !== null) {
      socket.data.waiting = null;
      void socket.leave(room.waiting(waiting));
    }
    if (seat === null) return;
    socket.data.seat = null;
    void socket.leave(room[seat.role](seat.campaignId));
    if (hub.leave(seat.campaignId, userId, socket.id)) sendPresence(seat.campaignId);
  }

  function wait(socket: PlaySocket, campaignId: string): void {
    socket.data.waiting = campaignId;
    void socket.join(room.waiting(campaignId));
  }

  /** Seats the connection in the campaign's session, or says why not. */
  async function admit(socket: PlaySocket, scope: CampaignScope): Promise<JoinResult> {
    const stages = await stagesOf(db, scope, now());
    if (stages === null) {
      wait(socket, scope.campaignId);
      return { status: 'no-session' };
    }
    const member = await presenceMemberOf(db, scope);
    // The connection may have gone while the database was asked.
    if (socket.disconnected) return { status: 'not-found' };
    if (!hub.enter(scope.campaignId, member, socket.id)) {
      wait(socket, scope.campaignId);
      return { status: 'full' };
    }
    socket.data.seat = { campaignId: scope.campaignId, role: scope.role };
    void socket.join(room[scope.role](scope.campaignId));
    sendPresence(scope.campaignId);
    return {
      status: 'joined',
      stage: scope.role === 'gm' ? stages.gm : stages.player,
      presence: hub.presence(scope.campaignId),
    };
  }

  /**
   * One action: checks the sender is seated and has, right now, the role it takes in this
   * campaign, runs it, answers, and sends everyone the stage and whatever else it changed. A
   * refusal is answered in our own words; a fault of ours with a fixed message.
   */
  async function act(
    socket: PlaySocket,
    role: ActionRole,
    reply: (result: ActionResult) => void,
    run: (scope: CampaignScope) => Promise<Effects> | Promise<void>,
    reveals = false,
  ): Promise<void> {
    const refuse = (message: string) => {
      reply(actionResultSchema.parse({ ok: false, message }));
    };
    const { seat, userId } = socket.data;
    if (seat === null) {
      refuse(NOT_JOINED);
      return;
    }
    try {
      const scope = await loadCampaignScope(db, userId, seat.campaignId);
      if (scope === null || (role !== 'either' && scope.role !== role)) {
        refuse(role === 'player' ? ONLY_PLAYERS : ONLY_GM);
        return;
      }
      const effects = (await run(scope)) ?? {};
      reply({ ok: true });
      if (effects.stage !== false) await sendStage(scope);
      // Bringing something into sight may have revealed it (D-52): journals read again.
      if (reveals || effects.journal === true) sendJournalChanged(scope.campaignId);
      if (reveals || effects.logged === true) sendLogChanged(scope.campaignId);
      for (const characterId of effects.sheets ?? []) {
        sendSheetChanged(scope.campaignId, characterId);
      }
    } catch (error) {
      const report = reportError(error);
      if (report.statusCode >= 500) log.error({ err: report.log }, 'live action failed');
      refuse(report.body.message);
    }
  }

  // No Stagehand session, no connection.
  nsp.use((socket, next) => {
    auth.api
      .getSession({ headers: fromNodeHeaders(socket.request.headers) })
      .then((session) => {
        if (session === null) {
          next(new Error('unauthorized'));
          return;
        }
        socket.data.userId = session.user.id;
        socket.data.seat = null;
        socket.data.waiting = null;
        socket.data.lastEmoteAt = 0;
        socket.data.lastFreeRollAt = 0;
        socket.data.lastInvestigateAt = 0;
        next();
      })
      .catch((error: unknown) => {
        logFault(error, 'live room sign-in check failed');
        next(new Error('unauthorized'));
      });
  });

  nsp.on('connection', (socket) => {
    let windowStart = Date.now();
    let events = 0;
    socket.use((_packet, next) => {
      const now = Date.now();
      if (now - windowStart > EVENT_BUDGET.perMs) {
        windowStart = now;
        events = 0;
      }
      events += 1;
      if (events > EVENT_BUDGET.events) {
        socket.disconnect(true);
        return;
      }
      next();
    });

    socket.on(PLAY_SOCKET.join, (payload: unknown, reply: unknown) => {
      if (typeof reply !== 'function') return;
      const answer = (result: JoinResult) => {
        (reply as (result: JoinResult) => void)(joinResultSchema.parse(result));
      };
      const parsed = joinRequestSchema.safeParse(payload);
      if (!parsed.success) {
        answer({ status: 'not-found' });
        return;
      }
      const { campaignId } = parsed.data;

      void (async () => {
        const scope = await loadCampaignScope(db, socket.data.userId, campaignId);
        // Joining leaves whatever this connection was in, even when the new join is refused.
        vacate(socket);
        if (scope === null) {
          answer({ status: 'not-found' });
          return;
        }
        await inTurn(campaignId, 'live join failed', async () => {
          answer(await admit(socket, scope));
        });
      })().catch((error: unknown) => {
        // Unanswered: the browser's wait runs out and it asks again.
        logFault(error, 'live join failed');
      });
    });

    /** An action with a payload: checked against `schema`, refused with `invalid` if it fails. */
    function on<T>(
      role: ActionRole,
      event: string,
      schema: z.ZodType<T>,
      invalid: string,
      run: (scope: CampaignScope, request: T) => Promise<Effects> | Promise<void>,
      reveals = false,
    ): void {
      socket.on(event, (payload: unknown, reply: unknown) => {
        if (typeof reply !== 'function') return;
        const answer = reply as (result: ActionResult) => void;
        const parsed = schema.safeParse(payload);
        if (!parsed.success) {
          answer({ ok: false, message: invalid });
          return;
        }
        void act(socket, role, answer, (scope) => run(scope, parsed.data), reveals);
      });
    }
    function onGm<T>(
      event: string,
      schema: z.ZodType<T>,
      invalid: string,
      run: (scope: CampaignScope, request: T) => Promise<Effects> | Promise<void>,
      reveals = false,
    ): void {
      on('gm', event, schema, invalid, run, reveals);
    }

    onGm(
      PLAY_SOCKET.loadScene,
      loadSceneRequestSchema,
      'Choose a scene to load',
      (scope, request) => loadSceneLive(db, scope, request.sceneId),
      true,
    );

    // The control desk (F3.4).
    onGm(
      PLAY_SOCKET.addObject,
      addObjectRequestSchema,
      'Choose a record or a PC to add',
      (scope, request) => addLiveObject(db, scope, request, now()),
      true,
    );
    onGm(
      PLAY_SOCKET.moveObject,
      moveObjectRequestSchema,
      'That place is not on the stage',
      (scope, request) => moveLiveObject(db, scope, request, now()),
    );
    onGm(PLAY_SOCKET.removeObject, objectRequestSchema, NOT_ON_STAGE, (scope, { id }) =>
      removeLiveObject(db, scope, id),
    );
    for (const [event, kind, shown] of [
      [PLAY_SOCKET.showProp, 'prop', true],
      [PLAY_SOCKET.hideProp, 'prop', false],
      [PLAY_SOCKET.raisePuppet, 'puppet', true],
      [PLAY_SOCKET.lowerPuppet, 'puppet', false],
    ] as const) {
      onGm(
        event,
        objectRequestSchema,
        NOT_ON_STAGE,
        (scope, { id }) => setLiveObjectShown(db, scope, id, kind, shown, now()),
        shown,
      );
    }

    // Travel (F5.4): the loaded transition scene plays, or stops where it is.
    for (const [event, playing] of [
      [PLAY_SOCKET.playTravel, true],
      [PLAY_SOCKET.pauseTravel, false],
    ] as const) {
      socket.on(event, (reply: unknown) => {
        if (typeof reply !== 'function') return;
        void act(socket, 'gm', reply as (result: ActionResult) => void, (scope) =>
          setTravelPlaying(db, scope, playing, now()),
        );
      });
    }

    // Battle mode (F5.5): the mat, and the tokens on it.
    onGm(
      PLAY_SOCKET.startBattle,
      startBattleRequestSchema,
      'Choose a mat size',
      async (scope, request) => {
        await startBattle(db, scope, request.size, now());
        return { logged: true };
      },
    );
    onGm(PLAY_SOCKET.endBattle, endBattleRequestSchema, 'Nothing to end', async (scope) => {
      await endBattle(db, scope);
      return { logged: true };
    });
    onGm(
      PLAY_SOCKET.moveToken,
      moveTokenRequestSchema,
      'That square is not on the mat',
      (scope, request) => moveToken(db, scope, request.id, request.square),
      true,
    );

    // Painting the mat (F5.6): sent in chunks as it is drawn, and not logged.
    onGm(
      PLAY_SOCKET.paintStroke,
      paintStrokeRequestSchema,
      'That paint is not on the mat',
      (scope, request) => paintStroke(db, scope, request),
    );
    onGm(PLAY_SOCKET.undoStroke, paintRequestSchema, 'Nothing to undo', (scope) =>
      undoStroke(db, scope),
    );
    onGm(PLAY_SOCKET.clearPaint, paintRequestSchema, 'Nothing to clear', (scope) =>
      clearPaint(db, scope),
    );

    for (const [event, open] of [
      [PLAY_SOCKET.openCurtain, true],
      [PLAY_SOCKET.closeCurtain, false],
    ] as const) {
      socket.on(event, (reply: unknown) => {
        if (typeof reply !== 'function') return;
        void act(
          socket,
          'gm',
          reply as (result: ActionResult) => void,
          (scope) => setCurtain(db, scope, open, now()),
          open,
        );
      });
    }

    // Rolls, Hope and Fear (F3.6).
    onGm(
      PLAY_SOCKET.callRoll,
      rollCallRequestSchema,
      'Choose PCs, a trait and a difficulty',
      (scope, request) => callRolls(db, scope, request),
    );
    onGm(
      PLAY_SOCKET.cancelRoll,
      cancelRollRequestSchema,
      'Choose a called roll',
      (scope, request) => cancelRollCall(db, scope, request.callId),
    );
    onGm(
      PLAY_SOCKET.revealRoll,
      revealRollRequestSchema,
      'Choose a roll',
      async (scope, request) => {
        await revealRoll(db, scope, request.rollId);
        return { logged: true };
      },
    );
    onGm(
      PLAY_SOCKET.spendFear,
      spendFearRequestSchema,
      'Say how much Fear to spend',
      async (scope, request) => {
        await spendFearLive(db, scope, request);
        return { logged: true };
      },
    );
    onGm(
      PLAY_SOCKET.setRest,
      setRestRequestSchema,
      'Say whether Rest is on',
      async (scope, request) => {
        const changed = await setRestLive(db, scope, request.rest);
        return changed ? { logged: true } : { stage: false };
      },
    );
    onGm(PLAY_SOCKET.setFear, setFearRequestSchema, 'Say how much Fear', async (scope, request) => {
      await setFearLive(db, scope, request.fear);
      return { logged: true };
    });
    onGm(
      PLAY_SOCKET.setHope,
      setHopeRequestSchema,
      'Choose a PC and their Hope',
      async (scope, request) => {
        const changed = await setHopeLive(db, scope, request);
        return changed === null ? {} : { logged: true, sheets: [changed.characterId] };
      },
    );
    on(
      'player',
      PLAY_SOCKET.makeRoll,
      makeRollRequestSchema,
      'Choose a called roll',
      async (scope, request) => {
        const { characterId } = await makeRoll(db, scope, request, rollDie, rollAny);
        return { logged: true, sheets: [characterId] };
      },
    );

    // Investigating (D-78): a player asks about a prop or item; the GM allows or denies.
    on(
      'player',
      PLAY_SOCKET.askInvestigation,
      investigationRequestSchema,
      'Choose something to investigate',
      async (scope, request) => {
        const at = Date.now();
        if (at - socket.data.lastInvestigateAt < INVESTIGATE_GAP_MS) {
          throw httpError(429, TOO_QUICK);
        }
        socket.data.lastInvestigateAt = at;
        await askInvestigation(db, scope, request.recordId);
      },
    );
    onGm(
      PLAY_SOCKET.allowInvestigation,
      investigationRequestSchema,
      'Choose a request',
      async (scope, request) => {
        await answerInvestigation(db, scope, request.recordId, true);
        return { logged: true, journal: true };
      },
    );
    onGm(
      PLAY_SOCKET.denyInvestigation,
      investigationRequestSchema,
      'Choose a request',
      async (scope, request) => {
        const denied = await answerInvestigation(db, scope, request.recordId, false);
        await inTurn(scope.campaignId, 'investigation answer failed', () => {
          nsp.to(room.player(scope.campaignId)).emit(
            PLAY_SOCKET.investigationDenied,
            investigationDeniedSchema.parse({
              recordId: request.recordId,
              recordName: denied.recordName,
              userId: denied.askedBy,
            }),
          );
        });
        return { logged: true };
      },
    );

    // Free rolls (F4.2): anyone at the table; only the GM privately, and then to the GM only.
    on(
      'either',
      PLAY_SOCKET.freeRoll,
      freeRollRequestSchema,
      'Choose a die and how many',
      async (scope, request) => {
        const now = Date.now();
        if (now - socket.data.lastFreeRollAt < FREE_ROLL_GAP_MS) throw httpError(429, TOO_QUICK);
        socket.data.lastFreeRollAt = now;
        const roll = await makeFreeRoll(db, scope, request, rollAny);
        await inTurn(scope.campaignId, 'free roll broadcast failed', () => {
          const to = nsp.to(room.gm(scope.campaignId));
          (roll.private ? to : to.to(room.player(scope.campaignId))).emit(
            PLAY_SOCKET.freeRoll,
            roll,
          );
        });
        return { stage: false, logged: true };
      },
    );

    // Puppet motion (F3.7). An emote: the GM on any raised puppet, a player on their own PC's.
    on(
      'either',
      PLAY_SOCKET.emote,
      emoteRequestSchema,
      'Choose a puppet and an emote',
      async (scope, request) => {
        const now = Date.now();
        if (now - socket.data.lastEmoteAt < EMOTE_GAP_MS) throw httpError(429, TOO_QUICK);
        socket.data.lastEmoteAt = now;
        await checkEmote(db, scope, request.id);
        const played: EmotePlayed = {
          id: randomUUID(),
          objectId: request.id,
          emote: request.emote,
        };
        // In turn, so it can't overtake the stage that brought the puppet up.
        await inTurn(scope.campaignId, 'emote broadcast failed', () => {
          nsp
            .to(room.gm(scope.campaignId))
            .to(room.player(scope.campaignId))
            .emit(PLAY_SOCKET.emote, played);
        });
        return { stage: false };
      },
    );

    // NPC takeover (F3.8): the GM's voice goes to a raised NPC puppet, or back. Checked and
    // set in turn, so a stage change that lowers that NPC can't slip between the two.
    onGm(PLAY_SOCKET.takeOverNpc, objectRequestSchema, NO_NPC, async (scope, { id }) => {
      await queued(scope.campaignId, 'npc takeover failed', async () => {
        await checkTakeover(db, scope, id);
        if (hub.setVoicing(scope.campaignId, id)) sendPresence(scope.campaignId);
      });
      return { stage: false };
    });
    onGm(PLAY_SOCKET.releaseNpc, releaseRequestSchema, 'Nothing to release', async (scope) => {
      await queued(scope.campaignId, 'npc release failed', () => {
        if (hub.setVoicing(scope.campaignId, null)) sendPresence(scope.campaignId);
        return Promise.resolve();
      });
      return { stage: false };
    });

    // Talking (F3.7): never answered, never stored; everyone gets it as presence.
    socket.on(PLAY_SOCKET.speaking, (payload: unknown) => {
      const parsed = speakingRequestSchema.safeParse(payload);
      const { seat, userId } = socket.data;
      if (!parsed.success || seat === null) return;
      if (hub.setSpeaking(seat.campaignId, userId, parsed.data.speaking)) {
        sendPresence(seat.campaignId);
      }
    });

    socket.on('disconnect', () => {
      vacate(socket);
    });
  });

  return {
    sessionStarted(campaignId) {
      nsp.to(room.waiting(campaignId)).emit(PLAY_SOCKET.started);
    },

    sessionEnded(campaignId) {
      void inTurn(campaignId, 'live session end failed', () => {
        nsp
          .to(room.gm(campaignId))
          .to(room.player(campaignId))
          .to(room.waiting(campaignId))
          .emit(PLAY_SOCKET.ended);
        hub.clear(campaignId);
        clearPassTimer(campaignId);
        // Everyone who was in it now waits for the next one.
        for (const socket of nsp.sockets.values()) {
          const { seat } = socket.data;
          if (seat?.campaignId !== campaignId) continue;
          socket.data.seat = null;
          void socket.leave(room[seat.role](campaignId));
          wait(socket, campaignId);
        }
      });
    },

    memberRemoved(campaignId, userId) {
      for (const socket of nsp.sockets.values()) {
        const { seat, waiting } = socket.data;
        if (socket.data.userId !== userId) continue;
        if (seat?.campaignId !== campaignId && waiting !== campaignId) continue;
        vacate(socket);
        socket.disconnect(true);
      }
    },

    stageChanged(scope) {
      void sendStage(scope);
    },

    journalChanged(campaignId) {
      sendJournalChanged(campaignId);
    },

    sheetChanged(campaignId, characterId) {
      sendSheetChanged(campaignId, characterId);
    },

    logChanged(campaignId) {
      sendLogChanged(campaignId);
    },
  };
}
