/**
 * Investigating a prop or item at the table (D-78, governance §12 "Inspecting a prop"). Part of
 * the campaign data-access layer: every query is scoped to `scope.campaignId`.
 *
 * A player asks about a revealed prop or item with hidden details not yet shared; the request
 * waits (`play_investigations`, one a record) until the GM allows it, which shares the hidden
 * details with every player for good (`records.details_shared_at`), or denies it. Both answers
 * are logged. The GM can also share or take back the details on the record page, with or without
 * a session.
 */
import {
  hiddenDetailsOf,
  investigationSchema,
  isInvestigable,
  type Investigation,
  type RichText,
} from '@stagehand/shared';
import { and, asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import type { Database } from '../db/client';
import { campaignMembers, characters, playInvestigations, records, users } from '../db/schema';
import { httpError } from '../http/errors';
import { shownName } from '../users/profile';

import type { DbOrTx } from './members';
import type { CampaignScope } from './scope';
import { lockRunning, logEvent, type SessionRow, type Tx } from './session-core';

const NOT_INVESTIGABLE = 'There is nothing more to find on that';
const NO_REQUEST = 'That request is no longer waiting';

/** What an `investigate` event keeps (its `data`): who asked, and the GM's answer. */
export const investigateEventSchema = z.object({
  askedBy: z.string(),
  outcome: z.enum(['allowed', 'denied']),
});

/** "Vex asked to investigate The Old Well: allowed". */
export function investigateText(data: unknown, recordName: string): string {
  const event = investigateEventSchema.safeParse(data);
  if (!event.success) return `Answered an investigation of ${recordName}`;
  return `${event.data.askedBy} asked to investigate ${recordName}: ${event.data.outcome}`;
}

/** The record, held for the change: its type, whether it is revealed, its hidden details. */
async function lockRecord(tx: Tx, scope: CampaignScope, recordId: string) {
  const [record] = await tx
    .select({
      type: records.type,
      revealedAt: records.revealedAt,
      detailsSharedAt: records.detailsSharedAt,
      hiddenDetails: sql<RichText | null>`${records.fields} -> 'hiddenDetails'`,
    })
    .from(records)
    .where(and(eq(records.id, recordId), eq(records.campaignId, scope.campaignId)))
    .for('update');
  if (record === undefined) throw httpError(404, 'Record not found');
  const details =
    record.hiddenDetails === null
      ? null
      : hiddenDetailsOf(record.type, { hiddenDetails: record.hiddenDetails });
  return { ...record, details };
}

/** Only the hidden details' timestamp changes: an edit time stays the GM's own. */
async function markShared(tx: Tx, scope: CampaignScope, recordId: string, shared: boolean) {
  await tx
    .update(records)
    .set({ detailsSharedAt: shared ? new Date() : null, updatedAt: sql`${records.updatedAt}` })
    .where(and(eq(records.id, recordId), eq(records.campaignId, scope.campaignId)));
}

/**
 * A player asks to investigate a prop or item (§13 `investigate:ask`). Refused unless players
 * have the record, it is a prop or item with hidden details not shared yet, and no request on it
 * is waiting already (whoever asked).
 */
export async function askInvestigation(
  db: Database,
  scope: CampaignScope,
  recordId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const session = await lockRunning(tx, scope);
    const record = await lockRecord(tx, scope, recordId);
    if (record.revealedAt === null) throw httpError(404, 'Record not found');
    if (!isInvestigable(record.type) || record.details === null) {
      throw httpError(409, NOT_INVESTIGABLE);
    }
    if (record.detailsSharedAt !== null) throw httpError(409, 'That is already shared');

    const [member] = await tx
      .select({ characterId: campaignMembers.characterId })
      .from(campaignMembers)
      .where(
        and(
          eq(campaignMembers.campaignId, scope.campaignId),
          eq(campaignMembers.userId, scope.userId),
        ),
      );
    const inserted = await tx
      .insert(playInvestigations)
      .values({
        playSessionId: session.id,
        recordId,
        campaignId: scope.campaignId,
        askedBy: scope.userId,
        characterId: member?.characterId ?? null,
      })
      .onConflictDoNothing()
      .returning({ recordId: playInvestigations.recordId });
    if (inserted.length === 0) throw httpError(409, 'Someone is already waiting on the GM');
  });
}

/**
 * The GM answers a request (§13 `investigate:allow` / `deny`). Allowing shares the hidden
 * details with every player; either way the request goes and the answer is logged. Answers who
 * asked, so a denied player can be told.
 */
export async function answerInvestigation(
  db: Database,
  scope: CampaignScope,
  recordId: string,
  allow: boolean,
): Promise<{ askedBy: string; recordName: string }> {
  return db.transaction(async (tx) => {
    const session = await lockRunning(tx, scope);
    await lockRecord(tx, scope, recordId);
    const [request] = await askerRows(tx, scope, session, recordId);
    if (request === undefined) throw httpError(404, NO_REQUEST);

    await tx
      .delete(playInvestigations)
      .where(
        and(
          eq(playInvestigations.playSessionId, session.id),
          eq(playInvestigations.recordId, recordId),
        ),
      );
    if (allow) await markShared(tx, scope, recordId, true);
    await logEvent(tx, scope, session, 'investigate', {
      actorUserId: scope.userId,
      recordId,
      data: { askedBy: askerName(request), outcome: allow ? 'allowed' : 'denied' },
    });
    return { askedBy: request.askedBy, recordName: request.recordName };
  });
}

/**
 * Shares a prop's or item's hidden details with players, or takes them back (the record page,
 * D-78), with or without a session. Sharing drops a request waiting on it, as Allow would.
 * Refused for a record of another type; nothing changes when nothing would.
 */
export async function setDetailsShared(
  db: Database,
  scope: CampaignScope,
  recordId: string,
  shared: boolean,
): Promise<void> {
  await db.transaction(async (tx) => {
    const record = await lockRecord(tx, scope, recordId);
    if (!isInvestigable(record.type)) throw httpError(409, 'Only props and items have this');
    if ((record.detailsSharedAt !== null) !== shared) {
      await markShared(tx, scope, recordId, shared);
    }
    if (shared) await dropInvestigations(tx, scope, recordId);
  });
}

/** Drops any request waiting on a record: it was un-revealed, or its details shared. */
export async function dropInvestigations(
  tx: DbOrTx,
  scope: CampaignScope,
  recordId: string,
): Promise<void> {
  await tx
    .delete(playInvestigations)
    .where(
      and(
        eq(playInvestigations.campaignId, scope.campaignId),
        eq(playInvestigations.recordId, recordId),
      ),
    );
}

function askerRows(db: DbOrTx, scope: CampaignScope, session: SessionRow, recordId?: string) {
  return db
    .select({
      recordId: playInvestigations.recordId,
      recordName: records.name,
      askedBy: playInvestigations.askedBy,
      askedAt: playInvestigations.askedAt,
      characterName: characters.name,
      userName: users.name,
      displayName: users.displayName,
    })
    .from(playInvestigations)
    .innerJoin(
      records,
      and(
        eq(records.id, playInvestigations.recordId),
        eq(records.campaignId, playInvestigations.campaignId),
      ),
    )
    .innerJoin(users, eq(users.id, playInvestigations.askedBy))
    .leftJoin(
      characters,
      and(
        eq(characters.id, playInvestigations.characterId),
        eq(characters.campaignId, playInvestigations.campaignId),
      ),
    )
    .where(
      and(
        eq(playInvestigations.playSessionId, session.id),
        eq(playInvestigations.campaignId, scope.campaignId),
        recordId === undefined ? undefined : eq(playInvestigations.recordId, recordId),
      ),
    )
    .orderBy(asc(playInvestigations.askedAt), asc(records.name));
}

/** The asker's PC by name, or their own name without one. */
function askerName(row: {
  characterName: string | null;
  userName: string;
  displayName: string | null;
}): string {
  return row.characterName ?? shownName({ name: row.userName, displayName: row.displayName });
}

/**
 * The requests waiting, for the stage (§13): the GM's with the record and who asked, oldest
 * first; players' only which records, so everyone's Investigate on them waits.
 */
export async function investigationsOf(
  db: DbOrTx,
  scope: CampaignScope,
  session: SessionRow,
): Promise<{ gm: Investigation[]; player: string[] }> {
  const rows = await askerRows(db, scope, session);
  return {
    gm: rows.map((row) =>
      investigationSchema.parse({
        recordId: row.recordId,
        recordName: row.recordName,
        askedBy: askerName(row),
        askedAt: row.askedAt.toISOString(),
      }),
    ),
    player: rows.map((row) => row.recordId),
  };
}
