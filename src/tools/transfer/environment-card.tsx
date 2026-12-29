import { cn } from 'cn';
import {
  ChevronDownIcon,
  CircleCheckIcon,
  CircleXIcon,
  InfoIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { Trans, useTranslation } from 'react-i18next';

import { Note } from '@/components/tool-page';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import {
  type AdviceCode,
  type CheckStatus,
  type TransferEnvironmentReport,
  probeTransferEnvironment,
} from '@/lib/transfer/environment';

interface EnvironmentState {
  checking: boolean;
  report: TransferEnvironmentReport | null;
}

let envState: EnvironmentState = { checking: false, report: null };
const envListeners = new Set<() => void>();
let activeProbeController: AbortController | null = null;
let probeSeq = 0;

function commitEnv(next: EnvironmentState): void {
  envState = next;
  envListeners.forEach((listener) => listener());
}

function subscribeEnv(listener: () => void): () => void {
  envListeners.add(listener);
  return () => envListeners.delete(listener);
}

export function runEnvironmentCheck(): void {
  activeProbeController?.abort();
  const controller = new AbortController();
  activeProbeController = controller;
  probeSeq += 1;
  const seq = probeSeq;

  commitEnv({ checking: true, report: envState.report });

  void probeTransferEnvironment(controller.signal).then((report) => {
    if (seq !== probeSeq || controller.signal.aborted) {
      return;
    }
    activeProbeController = null;
    commitEnv({ checking: false, report });
  });
}

export function useTransferEnvironment(autoRun: boolean): EnvironmentState {
  const state = useSyncExternalStore(subscribeEnv, () => envState);

  useEffect(() => {
    if (autoRun && !envState.checking && envState.report === null) {
      runEnvironmentCheck();
    }
  }, [autoRun]);

  return state;
}

function StatusIcon({ status, className }: { status: CheckStatus; className?: string }) {
  switch (status) {
    case 'pass':
      return <CircleCheckIcon className={cn('size-4 shrink-0 text-emerald-600 dark:text-emerald-400', className)} />;
    case 'warn':
      return <TriangleAlertIcon className={cn('size-4 shrink-0 text-brand', className)} />;
    case 'fail':
      return <CircleXIcon className={cn('size-4 shrink-0 text-destructive', className)} />;
    case 'info':
      return <InfoIcon className={cn('size-4 shrink-0 text-muted-foreground', className)} />;
  }
}

function adviceTone(code: AdviceCode): 'info' | 'warning' {
  return code === 'localhostUrl' ? 'info' : 'warning';
}

interface EnvironmentCheckCardProps {
  /** Keeps the check panel open by default even when the environment passes, e.g. on the failure view. */
  defaultExpanded?: boolean;
  autoRun?: boolean;
}

export function EnvironmentCheckCard({ defaultExpanded = false, autoRun = true }: EnvironmentCheckCardProps) {
  const { t } = useTranslation();
  const { checking, report } = useTransferEnvironment(autoRun);
  const [userOpen, setUserOpen] = useState<boolean | null>(defaultExpanded ? true : null);

  const open = userOpen ?? (report !== null && report.overall !== 'ready');

  const candidateCount =
    report?.checks.candidates.reason === 'directIp'
      ? report.candidates.ipv4Count + report.candidates.ipv6Count
      : (report?.candidates.mdnsCount ?? 0);

  const summaryIcon = checking ? (
    <LoaderCircleIcon className="size-4 shrink-0 animate-spin text-brand motion-reduce:animate-none" />
  ) : report === null ? (
    <InfoIcon className="size-4 shrink-0 text-muted-foreground" />
  ) : report.overall === 'ready' ? (
    <CircleCheckIcon className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
  ) : report.overall === 'warning' ? (
    <TriangleAlertIcon className="size-4 shrink-0 text-brand" />
  ) : (
    <CircleXIcon className="size-4 shrink-0 text-destructive" />
  );

  const summaryTitle = checking
    ? t('transfer.env.checking')
    : report === null
      ? t('transfer.env.title')
      : t(`transfer.env.overall.${report.overall}`);

  const summaryDetail =
    !checking && report !== null
      ? report.overall === 'ready' && report.latencyMs !== null
        ? t('transfer.env.readyDetail', { ms: report.latencyMs })
        : report.checks.candidates.reason === 'mdnsOnlyFirefox'
          ? t('transfer.env.firefoxMdnsSummary')
          : report.overall === 'blocked'
            ? t('transfer.env.blockedDetail')
            : t('transfer.env.warningDetail')
      : null;

  return (
    <Card
      size="sm"
      className={cn(
        report && !checking && report.overall === 'blocked' && 'ring-destructive/40',
        report && !checking && report.overall === 'warning' && 'ring-brand/40'
      )}
    >
      <Collapsible open={open} onOpenChange={(nextOpen) => setUserOpen(nextOpen)}>
        <CardContent className="grid gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CollapsibleTrigger className="group flex min-w-0 flex-1 items-center gap-2.5 text-left">
              {summaryIcon}
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <span className="font-medium text-foreground">{summaryTitle}</span>
                {summaryDetail && <span className="text-xs text-muted-foreground">{summaryDetail}</span>}
              </div>
              <ChevronDownIcon className="ml-auto size-4 shrink-0 text-muted-foreground transition-transform group-data-panel-open:rotate-180 motion-reduce:transition-none" />
            </CollapsibleTrigger>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={checking}
              onClick={() => runEnvironmentCheck()}
              className="shrink-0"
            >
              <RefreshCwIcon
                data-icon="inline-start"
                className={cn(checking && 'animate-spin motion-reduce:animate-none')}
              />
              {t('transfer.env.recheck')}
            </Button>
          </div>

          <CollapsibleContent>
            {report && (
              <div className="grid gap-3 border-t pt-3">
                <dl className="grid gap-2 sm:grid-cols-2">
                  <div className="flex items-start gap-2.5 rounded-lg border bg-muted/30 p-3">
                    <StatusIcon status={report.checks.webrtc.status} className="mt-0.5" />
                    <div className="grid min-w-0 gap-0.5">
                      <dt className="text-xs font-medium text-foreground">{t('transfer.env.check.webrtc')}</dt>
                      <dd className="text-xs text-muted-foreground">
                        {t(`transfer.env.webrtc.${report.checks.webrtc.reason}`)}
                      </dd>
                    </div>
                  </div>

                  <div className="flex items-start gap-2.5 rounded-lg border bg-muted/30 p-3">
                    <StatusIcon status={report.checks.candidates.status} className="mt-0.5" />
                    <div className="grid min-w-0 gap-0.5">
                      <dt className="text-xs font-medium text-foreground">{t('transfer.env.check.candidates')}</dt>
                      <dd className="text-xs text-muted-foreground">
                        {t(`transfer.env.candidates.${report.checks.candidates.reason}`, { count: candidateCount })}
                      </dd>
                    </div>
                  </div>

                  <div className="flex items-start gap-2.5 rounded-lg border bg-muted/30 p-3">
                    <StatusIcon status={report.checks.loopback.status} className="mt-0.5" />
                    <div className="grid min-w-0 gap-0.5">
                      <dt className="text-xs font-medium text-foreground">{t('transfer.env.check.loopback')}</dt>
                      <dd className="text-xs text-muted-foreground">
                        {t(`transfer.env.loopback.${report.checks.loopback.reason}`, {
                          ms: report.latencyMs ?? 0,
                        })}
                      </dd>
                    </div>
                  </div>

                  <div className="flex items-start gap-2.5 rounded-lg border bg-muted/30 p-3">
                    <StatusIcon status={report.checks.camera.status} className="mt-0.5" />
                    <div className="grid min-w-0 gap-0.5">
                      <dt className="text-xs font-medium text-foreground">{t('transfer.env.check.camera')}</dt>
                      <dd className="text-xs text-muted-foreground">
                        {t(`transfer.env.camera.${report.checks.camera.reason}`)}
                      </dd>
                    </div>
                  </div>
                </dl>

                {report.advice.map((code) => {
                  const tone = adviceTone(code);
                  return (
                    <Note key={code} tone={tone} icon={tone === 'warning' ? TriangleAlertIcon : InfoIcon}>
                      <p>
                        <Trans
                          i18nKey={`transfer.env.advice.${code}`}
                          components={{ code: <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs" /> }}
                        />
                      </p>
                    </Note>
                  );
                })}
              </div>
            )}
          </CollapsibleContent>
        </CardContent>
      </Collapsible>
    </Card>
  );
}
