import { describe, expect, it } from 'vitest';

import {
  actionResultSchema,
  addObjectRequestSchema,
  endBattleRequestSchema,
  gmStageSchema,
  moveTokenRequestSchema,
  paintRequestSchema,
  paintStrokeRequestSchema,
  startBattleRequestSchema,
  joinRequestSchema,
  joinResultSchema,
  liveStageSchema,
  loadSceneRequestSchema,
  moveObjectRequestSchema,
  objectRequestSchema,
  PLAY_SOCKET,
  playerStageSchema,
  presenceSchema,
  releaseRequestSchema,
} from './play-sessions';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const session = { id: id(1), number: 3, startedAt: '2026-11-15T19:00:00.000Z' };
const image = { assetId: id(2), width: 640, height: 1024, version: 3 };
const placed = {
  id: id(3),
  kind: 'prop',
  across: 0.5,
  up: 0,
  depthTick: 5,
  scale: 1,
  flipped: false,
  mount: 'stand',
  passFrom: null,
};
const stage = {
  session,
  sceneLoad: 1,
  curtainOpen: true,
  backdrop: image,
  travel: null,
  rest: false,
  fear: 3,
  fearCap: 12,
  lastFearSpend: null,
  calls: [],
  lastRoll: null,
  // The GM's alone; a player's copy drops it.
  party: [],
  battle: null,
  // Nothing waiting on the GM (D-78); each role's list has its own shape.
  investigations: [],
};

describe('the players’ stage', () => {
  it('keeps an image, a place and the record to inspect for each object, and drops the rest', () => {
    const parsed = playerStageSchema.parse({
      role: 'player',
      ...stage,
      // What a careless server might send along: none of it may reach a player.
      scene: { id: id(9), name: 'The ambush' },
      objects: [
        {
          ...placed,
          image,
          recordId: id(4),
          characterId: null,
          shown: true,
          record: { id: id(4), type: 'prop', name: 'The cursed well' },
          hiddenDetails: 'A key at the bottom',
        },
      ],
    });

    expect(parsed).toEqual({
      role: 'player',
      ...stage,
      party: undefined,
      objects: [{ ...placed, image, recordId: id(4), characterId: null }],
    });
    expect(parsed).not.toHaveProperty('party');
    expect(JSON.stringify(parsed)).not.toContain('cursed');
    expect(JSON.stringify(parsed)).not.toContain('ambush');
  });

  it('holds only battle tokens on the mat, each with its picture (F5.5)', () => {
    const token = {
      id: id(5),
      side: 'monster',
      image,
      characterId: null,
      square: { column: 2, row: 3 },
    };
    const parsed = playerStageSchema.parse({
      role: 'player',
      ...stage,
      objects: [],
      battle: { size: 'small', strokes: [], tokens: [{ ...token, name: 'Goblin boss' }] },
    });

    expect(parsed.battle).toEqual({ size: 'small', strokes: [], tokens: [token] });
    expect(JSON.stringify(parsed)).not.toContain('Goblin');
    for (const wrong of [
      { ...token, square: null },
      { ...token, image: null },
      { ...token, side: 'ally' },
    ]) {
      expect(
        playerStageSchema.safeParse({
          role: 'player',
          ...stage,
          objects: [],
          battle: { size: 'small', strokes: [], tokens: [wrong] },
        }).success,
      ).toBe(false);
    }
  });

  it('refuses an object with no image: a player is only sent what can be drawn', () => {
    const result = playerStageSchema.safeParse({
      role: 'player',
      ...stage,
      objects: [{ ...placed, image: null }],
    });

    expect(result.success).toBe(false);
  });
});

describe('the GM’s stage', () => {
  const object = {
    ...placed,
    subject: { kind: 'record', id: id(4), type: 'prop', name: 'The cursed well', revealed: false },
    image: null,
    shown: false,
    travelMode: null,
  };

  it('holds a PC as a puppet, by name', () => {
    const pc = {
      ...placed,
      kind: 'puppet',
      mount: null,
      subject: { kind: 'pc', id: id(6), name: 'Vex Tidecaller' },
      image,
      shown: true,
      travelMode: null,
    };
    const parsed = gmStageSchema.parse({ role: 'gm', ...stage, scene: null, objects: [pc] });

    expect(parsed.objects).toEqual([pc]);
  });

  it("holds a transition scene's travel, what passes by and how each NPC travels (F5.4)", () => {
    const npc = {
      ...object,
      kind: 'puppet',
      mount: null,
      subject: { kind: 'record', id: id(7), type: 'npc', name: 'Old Marta', revealed: true },
      shown: true,
      passFrom: 1.25,
      travelMode: 'stationary',
    };
    const parsed = gmStageSchema.parse({
      role: 'gm',
      ...stage,
      travel: { playing: true, distance: 1.5 },
      scene: null,
      objects: [npc],
    });

    expect(parsed.travel).toEqual({ playing: true, distance: 1.5 });
    expect(parsed.objects).toEqual([npc]);
    expect(
      gmStageSchema.safeParse({
        role: 'gm',
        ...stage,
        scene: null,
        objects: [{ ...npc, travelMode: 'flying' }],
      }).success,
    ).toBe(false);
    expect(
      gmStageSchema.safeParse({
        role: 'gm',
        ...stage,
        travel: { playing: true, distance: -1 },
        scene: null,
        objects: [],
      }).success,
    ).toBe(false);
  });

  it('holds every battle token, on a square or beside the mat (F5.5)', () => {
    const battle = {
      size: 'large',
      strokes: [
        { id: id(7), tool: 'paint', color: 'blue', size: 'broad', points: [1, 1, 2, 2] },
        { id: id(8), tool: 'erase', color: null, size: 'medium', points: [1.5, 1.5] },
      ],
      tokens: [
        { id: id(5), side: 'pc', square: { column: 17, row: 0 } },
        { id: id(6), side: 'npc', square: null },
      ],
    };
    const parsed = gmStageSchema.parse({ role: 'gm', ...stage, scene: null, objects: [], battle });

    expect(parsed.battle).toEqual(battle);
    expect(
      gmStageSchema.safeParse({
        role: 'gm',
        ...stage,
        scene: null,
        objects: [],
        battle: { ...battle, size: 'huge' },
      }).success,
    ).toBe(false);
  });

  it('holds every object, in sight or not, with what it shows', () => {
    const parsed = gmStageSchema.parse({
      role: 'gm',
      ...stage,
      scene: { id: id(9), name: 'The ambush' },
      objects: [object],
    });

    expect(parsed.objects).toEqual([object]);
    expect(parsed.scene?.name).toBe('The ambush');
  });

  it('is told apart from a player’s by its role', () => {
    const gm = liveStageSchema.parse({ role: 'gm', ...stage, scene: null, objects: [object] });
    const player = liveStageSchema.parse({ role: 'player', ...stage, objects: [] });

    expect(gm.role).toBe('gm');
    expect(player.role).toBe('player');
    expect('scene' in player).toBe(false);
  });
});

describe('the live room’s messages', () => {
  it('uses the event names of governance §13', () => {
    expect(PLAY_SOCKET.loadScene).toBe('scene:load');
    expect(PLAY_SOCKET.openCurtain).toBe('scene:curtain.open');
    expect(PLAY_SOCKET.closeCurtain).toBe('scene:curtain.close');
    expect(PLAY_SOCKET.addObject).toBe('scene:object.add');
    expect(PLAY_SOCKET.moveObject).toBe('scene:object.move');
    expect(PLAY_SOCKET.removeObject).toBe('scene:object.remove');
    expect(PLAY_SOCKET.showProp).toBe('scene:object.show');
    expect(PLAY_SOCKET.hideProp).toBe('scene:object.hide');
    expect(PLAY_SOCKET.raisePuppet).toBe('puppet:raise');
    expect(PLAY_SOCKET.lowerPuppet).toBe('puppet:lower');
    expect(PLAY_SOCKET.path).toBe('/socket.io');
  });

  it('takes a campaign id to join, and nothing else', () => {
    expect(joinRequestSchema.safeParse({ campaignId: id(1) }).success).toBe(true);
    expect(joinRequestSchema.safeParse({ campaignId: 'nope' }).success).toBe(false);
    expect(joinRequestSchema.safeParse({ campaignId: id(1), role: 'gm' }).success).toBe(false);
  });

  it('answers a join with the stage, or with why not', () => {
    const joined = joinResultSchema.parse({
      status: 'joined',
      stage: { role: 'player', ...stage, objects: [] },
      presence: [
        {
          userId: id(5),
          displayName: 'Mara',
          avatarUrl: null,
          role: 'gm',
          characterName: null,
          characterId: null,
          speaking: false,
          voicing: null,
        },
      ],
    });

    expect(joined.status).toBe('joined');
    for (const status of ['no-session', 'full', 'not-found']) {
      expect(joinResultSchema.parse({ status })).toEqual({ status });
    }
    expect(joinResultSchema.safeParse({ status: 'kicked' }).success).toBe(false);
  });

  it('adds a record or a PC, never both or neither, and only inside the opening', () => {
    const ok = (request: unknown) => addObjectRequestSchema.safeParse(request).success;

    expect(ok({ id: id(1), recordId: id(2) })).toBe(true);
    expect(ok({ id: id(1), characterId: id(2), across: 0.2, depthTick: 0 })).toBe(true);
    expect(ok({ id: id(1), recordId: id(2), shown: true, mount: 'hang' })).toBe(true);
    expect(ok({ id: id(1) })).toBe(false);
    expect(ok({ id: id(1), recordId: id(2), characterId: id(3) })).toBe(false);
    expect(ok({ id: id(1), recordId: id(2), across: 1.5 })).toBe(false);
    expect(ok({ id: id(1), recordId: id(2), depthTick: 10 })).toBe(false);
    expect(ok({ id: id(1), recordId: id(2), name: 'Sneaky' })).toBe(false);
  });

  it('moves an object by any of its placement, and needs something to change', () => {
    const ok = (request: unknown) => moveObjectRequestSchema.safeParse(request).success;

    expect(ok({ id: id(1), across: 0, up: 1, scale: 2.5, flipped: true })).toBe(true);
    expect(ok({ id: id(1), mount: 'stand' })).toBe(true);
    expect(ok({ id: id(1) })).toBe(false);
    expect(ok({ id: id(1), scale: 3 })).toBe(false);
    expect(ok({ id: id(1), up: -0.1 })).toBe(false);
    expect(ok({ id: id(1), shown: true })).toBe(false);
    expect(objectRequestSchema.safeParse({ id: id(1) }).success).toBe(true);
    expect(objectRequestSchema.safeParse({ id: 'well' }).success).toBe(false);
  });

  it('lays out a mat by size, and moves a token onto a square or off the mat (F5.5)', () => {
    expect(PLAY_SOCKET.startBattle).toBe('battle:start');
    expect(PLAY_SOCKET.endBattle).toBe('battle:end');
    expect(PLAY_SOCKET.moveToken).toBe('battle:token.move');

    expect(startBattleRequestSchema.safeParse({ size: 'medium' }).success).toBe(true);
    expect(startBattleRequestSchema.safeParse({ size: 'huge' }).success).toBe(false);
    expect(endBattleRequestSchema.safeParse({}).success).toBe(true);
    expect(endBattleRequestSchema.safeParse({ size: 'small' }).success).toBe(false);

    const ok = (request: unknown) => moveTokenRequestSchema.safeParse(request).success;
    expect(ok({ id: id(1), square: { column: 0, row: 17 } })).toBe(true);
    expect(ok({ id: id(1), square: null })).toBe(true);
    expect(ok({ id: id(1), square: { column: 18, row: 0 } })).toBe(false);
    expect(ok({ id: id(1), square: { column: 1.5, row: 0 } })).toBe(false);
    expect(ok({ id: id(1) })).toBe(false);
  });

  it('paints a stroke in chunks of points, an erase with no color, and undoes or clears (F5.6)', () => {
    expect(PLAY_SOCKET.paintStroke).toBe('battle:paint');
    expect(PLAY_SOCKET.undoStroke).toBe('battle:paint.undo');
    expect(PLAY_SOCKET.clearPaint).toBe('battle:paint.clear');

    const ok = (request: unknown) => paintStrokeRequestSchema.safeParse(request).success;
    const stroke = { id: id(1), tool: 'paint', color: 'red', size: 'fine', points: [0, 0, 1.5, 2] };
    expect(ok(stroke)).toBe(true);
    expect(ok({ ...stroke, tool: 'erase', color: undefined })).toBe(true);
    // An erase has no color, and paint needs one.
    expect(ok({ ...stroke, tool: 'erase' })).toBe(false);
    expect(ok({ ...stroke, color: undefined })).toBe(false);
    expect(ok({ ...stroke, color: 'pink' })).toBe(false);
    expect(ok({ ...stroke, size: 'huge' })).toBe(false);
    // Points come in pairs, on the mat, at least one and at most 60 a message.
    expect(ok({ ...stroke, points: [1, 2, 3] })).toBe(false);
    expect(ok({ ...stroke, points: [] })).toBe(false);
    expect(ok({ ...stroke, points: [0, 18.5] })).toBe(false);
    expect(ok({ ...stroke, points: [-1, 0] })).toBe(false);
    expect(ok({ ...stroke, points: Array.from({ length: 120 }, () => 1) })).toBe(true);
    expect(ok({ ...stroke, points: Array.from({ length: 122 }, () => 1) })).toBe(false);

    expect(paintRequestSchema.safeParse({}).success).toBe(true);
    expect(paintRequestSchema.safeParse({ id: id(1) }).success).toBe(false);
  });

  it('takes a scene id to load', () => {
    expect(loadSceneRequestSchema.safeParse({ sceneId: id(1) }).success).toBe(true);
    expect(loadSceneRequestSchema.safeParse({}).success).toBe(false);
  });

  it('answers an action with ok, or with a reason', () => {
    expect(actionResultSchema.parse({ ok: true })).toEqual({ ok: true });
    expect(actionResultSchema.parse({ ok: false, message: 'Only the GM can do that' })).toEqual({
      ok: false,
      message: 'Only the GM can do that',
    });
    expect(actionResultSchema.safeParse({ ok: false }).success).toBe(false);
  });

  it('lists who is here with a name, a picture, a role and a PC', () => {
    const presence = presenceSchema.parse([
      {
        userId: id(5),
        displayName: 'Sam',
        avatarUrl: 'https://cdn.discordapp.com/avatars/1/a.png',
        role: 'player',
        characterName: 'Vex Tidecaller',
        characterId: id(6),
        speaking: true,
        voicing: null,
        email: 'sam@example.com',
      },
    ]);

    expect(presence[0]).not.toHaveProperty('email');
    expect(presence[0]?.characterName).toBe('Vex Tidecaller');
    expect(presence[0]?.speaking).toBe(true);
    // Who is talking is part of presence (F3.7): a member without it is refused.
    expect(presenceSchema.safeParse([{ ...presence[0], speaking: undefined }]).success).toBe(false);
  });

  it('names the NPC puppet the GM voices, and gives it back with nothing (F3.8)', () => {
    const gm = {
      userId: id(5),
      displayName: 'Mara',
      avatarUrl: null,
      role: 'gm',
      characterName: null,
      characterId: null,
      speaking: true,
    };
    expect(presenceSchema.parse([{ ...gm, voicing: id(7) }])[0]?.voicing).toBe(id(7));
    expect(presenceSchema.safeParse([{ ...gm, voicing: 'marta' }]).success).toBe(false);
    expect(presenceSchema.safeParse([{ ...gm, voicing: undefined }]).success).toBe(false);
    expect(releaseRequestSchema.safeParse({}).success).toBe(true);
    expect(releaseRequestSchema.safeParse({ id: id(7) }).success).toBe(false);
  });
});
