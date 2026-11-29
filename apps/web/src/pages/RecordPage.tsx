import {
  hiddenDetailsOf,
  isVisualSubject,
  RECORD_TYPE_LABELS,
  spotTypeOf,
} from '@stagehand/shared';
import { EyeIcon, EyeOffIcon, SearchIcon, SparklesIcon, TheaterIcon } from 'lucide-react';
import { Link, useNavigate, useParams } from 'react-router';

import { JournalRecordView } from '@/components/journal/JournalRecordView';
import { NotesSection } from '@/components/journal/NotesSection';
import { BacklinksPanel } from '@/components/records/BacklinksPanel';
import { RecordForm } from '@/components/records/RecordForm';
import { RecordNavigationProvider } from '@/components/records/RecordNavigationProvider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { VisualCard } from '@/components/visuals/VisualCard';
import { importPath } from '@/lib/ai-import';
import {
  useCampaign,
  useCreateScene,
  useRecord,
  useRecords,
  useRevealRecord,
  useShareDetails,
} from '@/lib/queries';
import { useRememberRecent } from '@/lib/recent-items';
import { recordsPath } from '@/lib/records';
import { scenePath } from '@/lib/scenes';
import { CampaignNotFound } from '@/pages/CampaignPage';

/**
 * Reveal to players, or Hide from players (F3.4, governance §7): whether this record may reach
 * players' journals. Showing it on stage during a session reveals it too.
 */
function RevealButton({
  campaignId,
  recordId,
  revealed,
}: {
  campaignId: string;
  recordId: string;
  revealed: boolean;
}) {
  const reveal = useRevealRecord(campaignId);
  return (
    <>
      {reveal.isError && (
        <span role="alert" className="text-sm text-destructive">
          {reveal.error.message}
        </span>
      )}
      <Button
        size="sm"
        variant="outline"
        aria-pressed={revealed}
        disabled={reveal.isPending}
        onClick={() => {
          reveal.mutate({ recordId, revealed: !revealed });
        }}
      >
        {revealed ? <EyeOffIcon aria-hidden /> : <EyeIcon aria-hidden />}
        {revealed ? 'Hide from players' : 'Reveal to players'}
      </Button>
    </>
  );
}

/**
 * Share hidden details, or Hide details again (D-78): whether players may read a revealed prop's
 * or item's hidden details, as an investigation the GM allowed at the table shares them.
 */
function ShareDetailsButton({
  campaignId,
  recordId,
  shared,
}: {
  campaignId: string;
  recordId: string;
  shared: boolean;
}) {
  const share = useShareDetails(campaignId);
  return (
    <>
      {share.isError && (
        <span role="alert" className="text-sm text-destructive">
          {share.error.message}
        </span>
      )}
      <Button
        size="sm"
        variant="outline"
        aria-pressed={shared}
        disabled={share.isPending}
        onClick={() => {
          share.mutate({ recordId, shared: !shared });
        }}
      >
        <SearchIcon aria-hidden />
        {shared ? 'Hide details again' : 'Share hidden details'}
      </Button>
    </>
  );
}

/**
 * On a Spot (F3.2, governance §12 "Scene builder" step 1): makes a scene named after the Spot,
 * with its backdrop, and opens it in the scene builder.
 */
function BuildSceneButton({
  campaignId,
  spot,
}: {
  campaignId: string;
  spot: { id: string; name: string };
}) {
  const create = useCreateScene(campaignId);
  const navigate = useNavigate();

  return (
    <>
      {create.isError && (
        <span role="alert" className="text-sm text-destructive">
          {create.error.message}
        </span>
      )}
      <Button
        size="sm"
        variant="outline"
        disabled={create.isPending}
        onClick={() => {
          create.mutate(
            { name: spot.name, spotId: spot.id },
            {
              onSuccess: (scene) => {
                void navigate(scenePath(campaignId, scene.id));
              },
            },
          );
        }}
      >
        <TheaterIcon aria-hidden />
        Build a scene here
      </Button>
    </>
  );
}

/**
 * `/campaigns/:campaignId/records/:recordId`: one record, autosaving as the GM edits, with
 * its visual (NPCs, Props, Items and Spots, F2.3) and backlinks in a side column (stacked
 * below on narrow screens). The app shell widens this page (`AppShell`).
 */
export function RecordPage() {
  const { campaignId = '', recordId = '' } = useParams();
  const campaignQuery = useCampaign(campaignId);
  const isGm = campaignQuery.data?.role === 'gm';
  const recordQuery = useRecord(campaignId, recordId, isGm);
  const { data: records } = useRecords(campaignId, undefined, isGm);
  const navigate = useNavigate();
  const loaded = recordQuery.data ?? null;
  useRememberRecent(campaignId, loaded === null ? null : { kind: 'record', id: loaded.id });

  if (campaignQuery.isPending) return <p className="text-muted-foreground">Loading…</p>;
  if (campaignQuery.isError) {
    return <p role="alert">Could not load this campaign. Try again in a moment.</p>;
  }
  const campaign = campaignQuery.data;
  if (campaign === null) return <CampaignNotFound />;

  const backLink = (
    <Link to={recordsPath(campaign.id)} className="text-sm text-muted-foreground hover:underline">
      ← Records
    </Link>
  );

  // Players read the record's public layer, from the journal (F3.5).
  if (!isGm) return <JournalRecordView campaign={campaign} recordId={recordId} />;
  if (recordQuery.isPending) return <p className="text-muted-foreground">Loading record…</p>;
  if (recordQuery.isError) {
    return <p role="alert">Could not load this record. Try again in a moment.</p>;
  }
  const record = recordQuery.data;
  if (record === null) {
    return (
      <div className="space-y-2">
        <h1 className="text-2xl font-bold">Record not found</h1>
        <p className="text-muted-foreground">It may have been deleted.</p>
        <Link to={recordsPath(campaign.id)} className="underline">
          Back to records
        </Link>
      </div>
    );
  }

  /** A transition Spot (F5.3): its backdrop loops on the stage, so the card shows how. */
  const transition = record.type === 'spot' && spotTypeOf(record.fields) === 'transition';

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-4">
        {backLink}
        <div className="flex items-center gap-2">
          {campaign.archivedAt === null && record.type === 'spot' && (
            <BuildSceneButton campaignId={campaign.id} spot={record} />
          )}
          {campaign.archivedAt === null &&
            record.revealedAt !== null &&
            hiddenDetailsOf(record.type, record.fields) !== null && (
              <ShareDetailsButton
                campaignId={campaign.id}
                recordId={record.id}
                shared={record.detailsSharedAt !== null}
              />
            )}
          {campaign.archivedAt === null && (
            <RevealButton
              campaignId={campaign.id}
              recordId={record.id}
              revealed={record.revealedAt !== null}
            />
          )}
          {campaign.archivedAt === null && (
            <Button asChild size="sm" variant="outline">
              <Link to={importPath(campaign.id, { mode: 'fill', record: record.id })}>
                <SparklesIcon aria-hidden />
                Fill in with AI
              </Link>
            </Button>
          )}
          {transition && <Badge variant="outline">Transition</Badge>}
          <Badge variant="secondary">{RECORD_TYPE_LABELS[record.type]}</Badge>
        </div>
      </div>

      {campaign.archivedAt !== null && (
        <div className="rounded-md border bg-muted px-4 py-3 text-sm">
          This campaign is archived, so its records are read-only.
        </div>
      )}

      <RecordNavigationProvider campaignId={campaign.id}>
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_18rem] lg:items-start">
          <div className="min-w-0 space-y-6">
            <Card>
              <CardContent className="pt-6">
                <RecordForm
                  key={record.id}
                  campaign={campaign}
                  record={record}
                  records={records ?? []}
                  onDeleted={() => {
                    void navigate(recordsPath(campaign.id, record.type), { replace: true });
                  }}
                />
              </CardContent>
            </Card>
            {/* The table's notes, while players have the record (F3.5). */}
            {record.revealedAt !== null && (
              <Card>
                <CardContent className="pt-6">
                  <NotesSection
                    key={record.id}
                    campaignId={campaign.id}
                    subject={{ recordId: record.id }}
                    isGm
                    readOnly={campaign.archivedAt !== null}
                  />
                </CardContent>
              </Card>
            )}
          </div>
          <aside className="space-y-6 lg:sticky lg:top-6">
            {isVisualSubject(record.type) && (
              <VisualCard
                key={`visual-${record.id}`}
                campaignId={campaign.id}
                owner={{ recordId: record.id }}
                name={record.name}
                subject={record.type}
                readOnly={campaign.archivedAt !== null}
                loops={transition}
              />
            )}
            <BacklinksPanel
              key={record.id}
              campaignId={campaign.id}
              recordId={record.id}
              recordType={record.type}
            />
          </aside>
        </div>
      </RecordNavigationProvider>
    </div>
  );
}
