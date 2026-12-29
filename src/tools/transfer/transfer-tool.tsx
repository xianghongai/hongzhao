import { cn } from 'cn';
import type { TFunction } from 'i18next';
import {
  ArrowDownToLineIcon,
  ArrowLeftRightIcon,
  ArrowUpFromLineIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FileIcon,
  ImageIcon,
  InfoIcon,
  LinkIcon,
  LoaderCircleIcon,
  QrCodeIcon,
  RefreshCwIcon,
  SendIcon,
  TrashIcon,
  TriangleAlertIcon,
  UnplugIcon,
  UploadIcon,
  WifiIcon,
  XIcon,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { toast } from 'sonner';

import { ClearButton } from '@/components/clear-button';
import { CopyButton } from '@/components/copy-button';
import { HelpPopover, type HelpSection } from '@/components/help-popover';
import { QrCodeView } from '@/components/qr-code-view';
import { QrScannerButton } from '@/components/qr-scanner';
import { Note, ToolPage } from '@/components/tool-page';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Separator } from '@/components/ui/separator';
import { Textarea } from '@/components/ui/textarea';
import { signalErrorText } from '@/i18n/messages';
import { saveBlob } from '@/lib/download';
import { DENSE_VERSION, encodeQr } from '@/lib/qr/encode';
import { ImageReadError, readQrCodes } from '@/lib/qr/read-image';
import { hashParams, isLoopback, siteBase } from '@/lib/share/link';
import { formatDateTime } from '@/lib/time';
import { MAX_FILE_SIZE, MAX_TEXT_LENGTH, formatBytes, formatSpeed, isPreviewableImage } from '@/lib/transfer/protocol';
import { OFFER_PARAM, SignalError, TRANSFER_ROUTE, answerCode, offerLink, parseSignal } from '@/lib/transfer/signal';
import { EnvironmentCheckCard } from '@/tools/transfer/environment-card';
import {
  type ActiveTransfer,
  type TransferItem,
  acceptAnswer,
  acceptOffer,
  cancelActiveTransfer,
  clearItems,
  disconnectSession,
  enqueueFiles,
  removeItem,
  resetSession,
  restoreItem,
  restoreItems,
  sendText,
  startAsInitiator,
  useTransferSession,
} from '@/tools/transfer/session';

function helpSections(t: TFunction): HelpSection[] {
  return [
    {
      title: t('transfer.help.stepsTitle'),
      items: [t('transfer.help.step1'), t('transfer.help.step2'), t('transfer.help.step3')],
    },
    {
      title: t('transfer.help.noCameraTitle'),
      items: [t('transfer.help.noCamera1'), t('transfer.help.noCamera2')],
    },
    {
      title: t('transfer.help.troubleshootTitle'),
      items: [t('transfer.help.troubleshoot1'), t('transfer.help.troubleshoot2'), t('transfer.help.troubleshoot3')],
    },
  ];
}

/** Offers "open" only when the whole text is one http(s) URL; opening stays the reader's choice. */
function singleUrl(text: string): string | null {
  const trimmed = text.trim();
  if (/\s/.test(trimmed)) {
    return null;
  }
  try {
    const url = new URL(trimmed);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

function ImageQrButton({ onDetect }: { onDetect: (text: string) => void }) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);

  const handleFile = async (file: File) => {
    try {
      const codes = await readQrCodes(file);
      if (codes.length === 0) {
        toast.error(t('common.noQrInImage'));
        return;
      }
      onDetect(codes[0]!);
    } catch (error) {
      toast.error(error instanceof ImageReadError ? t('common.imageUnreadable') : t('common.readFailed'));
    }
  };

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        className="sr-only"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) {
            void handleFile(file);
          }
        }}
      />
      <Button type="button" variant="outline" onClick={() => inputRef.current?.click()}>
        <ImageIcon data-icon="inline-start" />
        {t('transfer.fromImage')}
      </Button>
    </>
  );
}

function ActiveTransferBar({ transfer, queuedFiles }: { transfer: ActiveTransfer; queuedFiles: number }) {
  const { t } = useTranslation();
  const percent = transfer.size > 0 ? Math.min(100, Math.round((transfer.transferred / transfer.size) * 100)) : 100;

  return (
    <div className="grid gap-2 rounded-lg border bg-muted/40 p-3">
      <div className="flex items-center justify-between gap-2 text-sm">
        <div className="flex min-w-0 items-center gap-2">
          {transfer.direction === 'sending' ? (
            <ArrowUpFromLineIcon className="size-4 shrink-0 text-brand" />
          ) : (
            <ArrowDownToLineIcon className="size-4 shrink-0 text-brand" />
          )}
          <span className="truncate font-medium">{transfer.name}</span>
          {queuedFiles > 0 && (
            <Badge variant="secondary" className="shrink-0">
              {t('transfer.queued', { count: queuedFiles })}
            </Badge>
          )}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={t('transfer.cancelTransfer')}
          onClick={cancelActiveTransfer}
        >
          <XIcon />
        </Button>
      </div>
      <div
        className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-valuenow={percent}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div
          className="h-full rounded-full bg-brand transition-[width] duration-150 motion-reduce:transition-none"
          style={{ width: `${percent}%` }}
        />
      </div>
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          {transfer.direction === 'sending' ? t('transfer.sending') : t('transfer.receiving')} ·{' '}
          {formatBytes(transfer.transferred)} / {formatBytes(transfer.size)}
        </span>
        <span className="font-mono">
          {percent}%{transfer.speed > 0 ? ` · ${formatSpeed(transfer.speed)}` : ''}
        </span>
      </div>
    </div>
  );
}

function TransferHistoryCard({ items }: { items: readonly TransferItem[] }) {
  const { t } = useTranslation();

  const handleRemove = (id: string) => {
    const removed = removeItem(id);
    if (!removed) {
      return;
    }
    toast(t('transfer.itemDeleted'), {
      action: {
        label: t('common.undo'),
        onClick: () => restoreItem(removed.item, removed.index),
      },
    });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ArrowLeftRightIcon className="size-4 text-brand" />
          {t('transfer.history')}
          {items.length > 0 && <Badge variant="secondary">{items.length}</Badge>}
        </CardTitle>
        {items.length > 0 && (
          <CardAction>
            <ClearButton
              disabled={items.length === 0}
              onClear={() => {
                const previous = clearItems();
                return () => restoreItems(previous);
              }}
            />
          </CardAction>
        )}
      </CardHeader>
      <CardContent>
        {items.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">{t('transfer.historyEmpty')}</p>
        ) : (
          <ul className="grid gap-3">
            <AnimatePresence initial={false}>
              {items.map((item) => {
                const url = item.kind === 'text' ? singleUrl(item.text) : null;
                return (
                  <motion.li
                    key={item.id}
                    layout
                    initial={{ opacity: 0, y: -8 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, scale: 0.98 }}
                    transition={{ duration: 0.18, ease: 'easeOut' }}
                    className="grid gap-3 rounded-lg border bg-card/50 p-3.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Badge variant={item.direction === 'received' ? 'default' : 'secondary'}>
                          {item.direction === 'received' ? t('transfer.receivedBadge') : t('transfer.sentBadge')}
                        </Badge>
                        <span className="text-xs text-muted-foreground">{formatDateTime(item.at)}</span>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t('transfer.deleteItem')}
                        onClick={() => handleRemove(item.id)}
                      >
                        <TrashIcon />
                      </Button>
                    </div>

                    {item.kind === 'text' ? (
                      <>
                        <p className="max-h-72 overflow-auto rounded-md bg-muted/60 p-3 font-mono text-sm whitespace-pre-wrap wrap-anywhere select-all">
                          {item.text}
                        </p>
                        <div className="flex flex-wrap gap-2">
                          <CopyButton value={item.text} done={t('transfer.textCopied')} />
                          {url && (
                            <a
                              href={url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className={buttonVariants({ variant: 'outline', size: 'sm' })}
                            >
                              <ExternalLinkIcon data-icon="inline-start" />
                              {t('transfer.openLink')}
                            </a>
                          )}
                        </div>
                      </>
                    ) : (
                      <>
                        {isPreviewableImage(item.mime) && (
                          <div className="overflow-hidden rounded-md bg-muted/60">
                            <img
                              src={item.url}
                              alt={item.name}
                              className="max-h-64 w-full object-contain"
                              loading="lazy"
                            />
                          </div>
                        )}
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="flex min-w-0 items-center gap-2.5">
                            <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                              <FileIcon className="size-4" />
                            </span>
                            <div className="min-w-0">
                              <p className="truncate text-sm font-medium">{item.name}</p>
                              <p className="text-xs text-muted-foreground">{formatBytes(item.size)}</p>
                            </div>
                          </div>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => saveBlob(item.blob, item.name)}
                          >
                            <DownloadIcon data-icon="inline-start" />
                            {t('transfer.download')}
                          </Button>
                        </div>
                      </>
                    )}
                  </motion.li>
                );
              })}
            </AnimatePresence>
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function SendPanel({ activeTransfer, queuedFiles }: { activeTransfer: ActiveTransfer | null; queuedFiles: number }) {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textId = useId();

  const submitText = () => {
    if (text.trim() === '') {
      return;
    }
    if (sendText(text)) {
      setText('');
    }
  };

  const handleFiles = (files: Iterable<File>) => {
    const result = enqueueFiles(files);
    if (result.tooLarge.length > 0) {
      toast.error(
        t('transfer.fileTooLarge', {
          name: result.tooLarge[0],
          limit: formatBytes(MAX_FILE_SIZE),
        })
      );
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <SendIcon className="size-4 text-brand" />
          {t('transfer.sendTitle')}
        </CardTitle>
        <CardDescription>{t('transfer.sendDescription')}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-5">
        <div className="grid gap-3">
          <Field>
            <FieldLabel htmlFor={textId} className="sr-only">
              {t('transfer.textLabel')}
            </FieldLabel>
            <Textarea
              id={textId}
              value={text}
              maxLength={MAX_TEXT_LENGTH}
              placeholder={t('transfer.textPlaceholder')}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                  event.preventDefault();
                  submitText();
                }
              }}
              onPaste={(event) => {
                const pastedFiles = [...event.clipboardData.files];
                if (pastedFiles.length > 0) {
                  event.preventDefault();
                  handleFiles(pastedFiles);
                }
              }}
              className="max-h-60 min-h-28 font-mono wrap-anywhere max-md:placeholder:text-sm"
            />
          </Field>
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">{t('transfer.textShortcut')}</span>
            <Button type="button" onClick={submitText} disabled={text.trim() === ''}>
              <SendIcon data-icon="inline-start" />
              {t('transfer.sendText')}
            </Button>
          </div>
        </div>

        <Separator />

        <div
          onDragOver={(event) => {
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragging(false);
            if (event.dataTransfer.files.length > 0) {
              handleFiles(event.dataTransfer.files);
            }
          }}
          className={cn(
            'grid place-items-center gap-3 rounded-lg border border-dashed p-6 text-center transition-colors',
            dragging ? 'border-brand bg-brand/10' : 'border-border bg-muted/30'
          )}
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="sr-only"
            onChange={(event) => {
              if (event.target.files && event.target.files.length > 0) {
                handleFiles(event.target.files);
              }
              event.target.value = '';
            }}
          />
          <span className="flex size-10 items-center justify-center rounded-lg bg-brand/10 text-brand">
            <UploadIcon className="size-5" />
          </span>
          <div className="grid gap-1">
            <p className="text-sm font-medium">{t('transfer.dropFiles')}</p>
            <p className="text-xs text-muted-foreground">
              {t('transfer.fileLimit', { limit: formatBytes(MAX_FILE_SIZE) })}
            </p>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={() => fileInputRef.current?.click()}>
            <UploadIcon data-icon="inline-start" />
            {t('transfer.chooseFiles')}
          </Button>
        </div>

        {activeTransfer && <ActiveTransferBar transfer={activeTransfer} queuedFiles={queuedFiles} />}
      </CardContent>
    </Card>
  );
}

export default function TransferTool() {
  const { t } = useTranslation();
  const session = useTransferSession();
  const [joinInput, setJoinInput] = useState('');
  const [joinError, setJoinError] = useState('');
  const [answerInput, setAnswerInput] = useState('');
  const [answerError, setAnswerError] = useState('');
  const joinId = useId();
  const answerId = useId();
  const base = siteBase();

  // Opened from the initiator's offer QR/link: strip the parameter and auto-generate the answer.
  useEffect(() => {
    const incomingOffer = hashParams().get(OFFER_PARAM);
    if (!incomingOffer) {
      return;
    }
    history.replaceState(null, '', `${window.location.pathname}${window.location.search}${TRANSFER_ROUTE}`);
    void acceptOffer(incomingOffer).catch((error) => {
      if (error instanceof SignalError) {
        toast.error(signalErrorText(t, error));
      }
    });
  }, [t]);

  const fullOfferLink = useMemo(
    () => (session.offerToken ? offerLink(session.offerToken, base) : null),
    [session.offerToken, base]
  );
  const fullAnswerCode = useMemo(
    () => (session.answerToken ? answerCode(session.answerToken) : null),
    [session.answerToken]
  );
  const offerQr = useMemo(() => {
    if (!session.offerToken || !fullOfferLink) {
      return null;
    }
    const byLink = encodeQr(fullOfferLink, 'L');
    return byLink.ok ? byLink : encodeQr(`offer=${session.offerToken}`, 'L');
  }, [session.offerToken, fullOfferLink]);
  const answerQr = useMemo(() => (fullAnswerCode ? encodeQr(fullAnswerCode, 'L') : null), [fullAnswerCode]);

  const submitOffer = (raw: string): string | null => {
    setJoinError('');
    try {
      parseSignal(raw, 'offer');
    } catch (error) {
      const message = error instanceof SignalError ? signalErrorText(t, error) : t('errors.signal.corrupt');
      setJoinError(message);
      return message;
    }
    setJoinInput('');
    void acceptOffer(raw).catch((error) => {
      if (error instanceof SignalError) {
        toast.error(signalErrorText(t, error));
      }
    });
    return null;
  };

  const submitAnswer = (raw: string): string | null => {
    setAnswerError('');
    try {
      parseSignal(raw, 'answer');
    } catch (error) {
      const message = error instanceof SignalError ? signalErrorText(t, error) : t('errors.signal.corrupt');
      setAnswerError(message);
      return message;
    }
    setAnswerInput('');
    void acceptAnswer(raw).catch((error) => {
      if (error instanceof SignalError) {
        toast.error(signalErrorText(t, error));
      }
    });
    return null;
  };

  const inHandshake =
    session.phase === 'gathering-offer' ||
    session.phase === 'waiting-answer' ||
    session.phase === 'gathering-answer' ||
    session.phase === 'waiting-connect' ||
    session.phase === 'connecting';

  return (
    <ToolPage
      icon={ArrowLeftRightIcon}
      title={t('tools.transfer.title')}
      description={t('transfer.description')}
      help={<HelpPopover title={t('transfer.helpTitle')} sections={helpSections(t)} />}
      actions={
        <>
          {session.phase === 'connected' && (
            <Button variant="outline" size="sm" onClick={disconnectSession}>
              <UnplugIcon data-icon="inline-start" />
              {t('transfer.disconnect')}
            </Button>
          )}
          {inHandshake && (
            <Button variant="destructive" size="sm" onClick={disconnectSession}>
              <XIcon data-icon="inline-start" />
              {t('transfer.cancel')}
            </Button>
          )}
          {(session.phase === 'disconnected' || session.phase === 'failed') && session.items.length > 0 && (
            <Button variant="outline" size="sm" onClick={resetSession}>
              <RefreshCwIcon data-icon="inline-start" />
              {t('transfer.newSession')}
            </Button>
          )}
        </>
      }
    >
      <div className="grid gap-6">
        {session.phase === 'idle' && (
          <>
            <div className="grid items-start gap-6 lg:grid-cols-2">
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2">
                    <Badge variant="secondary">{t('transfer.optionBadge', { index: 1 })}</Badge>
                    <QrCodeIcon className="size-4 text-brand" />
                    {t('transfer.createTitle')}
                  </CardTitle>
                  <CardDescription>{t('transfer.createDescription')}</CardDescription>
                </CardHeader>
                <CardContent className="grid gap-4">
                  <Button size="lg" onClick={() => void startAsInitiator()} className="w-fit">
                    <WifiIcon data-icon="inline-start" />
                    {t('transfer.createAction')}
                  </Button>
                  <Note icon={InfoIcon}>
                    <p>{t('transfer.localOnlyNote')}</p>
                  </Note>
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2">
                    <Badge variant="secondary">{t('transfer.optionBadge', { index: 2 })}</Badge>
                    <LinkIcon className="size-4 text-brand" />
                    {t('transfer.joinTitle')}
                  </CardTitle>
                  <CardDescription>{t('transfer.joinDescription')}</CardDescription>
                </CardHeader>
                <CardContent>
                  <form
                    className="grid gap-4"
                    onSubmit={(event) => {
                      event.preventDefault();
                      submitOffer(joinInput);
                    }}
                  >
                    <Field data-invalid={joinError !== '' || undefined}>
                      <FieldLabel htmlFor={joinId}>{t('transfer.offerLabel')}</FieldLabel>
                      <Input
                        id={joinId}
                        value={joinInput}
                        placeholder={t('transfer.offerPlaceholder')}
                        autoComplete="off"
                        autoCapitalize="off"
                        spellCheck={false}
                        aria-invalid={joinError !== '' || undefined}
                        onChange={(event) => {
                          setJoinInput(event.target.value);
                          setJoinError('');
                        }}
                        className="font-mono max-md:placeholder:text-xs"
                      />
                      {joinError && <FieldError>{joinError}</FieldError>}
                    </Field>
                    <div className="flex flex-wrap gap-2">
                      <Button type="submit" disabled={joinInput.trim() === ''}>
                        <ArrowLeftRightIcon data-icon="inline-start" />
                        {t('transfer.joinAction')}
                      </Button>
                      <QrScannerButton
                        title={t('transfer.scanOfferTitle')}
                        description={t('transfer.scanOfferDescription')}
                        autoClose
                        onDetect={(scanned) => {
                          const error = submitOffer(scanned);
                          return error ?? t('transfer.offerScanned');
                        }}
                      />
                      <ImageQrButton
                        onDetect={(scanned) => {
                          const error = submitOffer(scanned);
                          if (error) {
                            toast.error(error);
                          }
                        }}
                      />
                    </div>
                  </form>
                </CardContent>
              </Card>
            </div>
            <EnvironmentCheckCard />
          </>
        )}

        {(session.phase === 'gathering-offer' || session.phase === 'gathering-answer') && (
          <Card>
            <CardContent className="flex items-center gap-3 py-8">
              <LoaderCircleIcon className="size-5 animate-spin text-brand motion-reduce:animate-none" />
              <p className="text-sm text-muted-foreground">
                {session.phase === 'gathering-offer' ? t('transfer.gatheringOffer') : t('transfer.gatheringAnswer')}
              </p>
            </CardContent>
          </Card>
        )}

        {session.phase === 'waiting-answer' && session.offerToken && fullOfferLink && (
          <div className="grid items-start gap-6 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Badge variant="secondary">{t('transfer.stepBadge', { step: 1 })}</Badge>
                  {t('transfer.step1OfferTitle')}
                </CardTitle>
                <CardDescription>{t('transfer.step1OfferDescription')}</CardDescription>
              </CardHeader>
              <CardContent className="grid gap-4">
                {offerQr?.ok ? (
                  <div className="grid gap-2">
                    <div className={cn('w-full', offerQr.qr.version > DENSE_VERSION ? 'max-w-80' : 'max-w-64')}>
                      <QrCodeView qr={offerQr.qr} label={t('transfer.offerQrLabel')} />
                    </div>
                    {offerQr.qr.version > DENSE_VERSION && (
                      <p className="text-xs text-muted-foreground">{t('transfer.denseQrHint')}</p>
                    )}
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">{t('transfer.qrTooDense')}</p>
                )}

                <div className="flex flex-wrap gap-2">
                  <CopyButton
                    value={fullOfferLink}
                    label={t('transfer.copyOfferLink')}
                    done={t('transfer.offerCopied')}
                  />
                  <CopyButton
                    value={`offer=${session.offerToken}`}
                    label={t('transfer.copyOfferCode')}
                    done={t('transfer.offerCodeCopied')}
                  />
                </div>

                {isLoopback(base) && (
                  <Note tone="warning" icon={TriangleAlertIcon}>
                    <p>
                      <Trans i18nKey="transfer.localhost" components={{ code: <code /> }} />
                    </p>
                  </Note>
                )}

                {session.localCandidateCount === 0 && (
                  <Note tone="warning" icon={TriangleAlertIcon}>
                    <p>{t('transfer.noLocalCandidates')}</p>
                  </Note>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Badge variant="secondary">{t('transfer.stepBadge', { step: 2 })}</Badge>
                  {t('transfer.step2AnswerTitle')}
                </CardTitle>
                <CardDescription>{t('transfer.step2AnswerDescription')}</CardDescription>
              </CardHeader>
              <CardContent>
                <form
                  className="grid gap-4"
                  onSubmit={(event) => {
                    event.preventDefault();
                    submitAnswer(answerInput);
                  }}
                >
                  <Field data-invalid={answerError !== '' || undefined}>
                    <FieldLabel htmlFor={answerId}>{t('transfer.answerLabel')}</FieldLabel>
                    <Input
                      id={answerId}
                      value={answerInput}
                      placeholder={t('transfer.answerPlaceholder')}
                      autoComplete="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      aria-invalid={answerError !== '' || undefined}
                      onChange={(event) => {
                        setAnswerInput(event.target.value);
                        setAnswerError('');
                      }}
                      className="font-mono max-md:placeholder:text-xs"
                    />
                    {answerError && <FieldError>{answerError}</FieldError>}
                  </Field>
                  <div className="flex flex-wrap gap-2">
                    <QrScannerButton
                      title={t('transfer.scanAnswerTitle')}
                      description={t('transfer.scanAnswerDescription')}
                      variant="default"
                      autoClose
                      onDetect={(scanned) => {
                        const error = submitAnswer(scanned);
                        return error ?? t('transfer.answerScanned');
                      }}
                    />
                    <Button type="submit" variant="outline" disabled={answerInput.trim() === ''}>
                      <ArrowLeftRightIcon data-icon="inline-start" />
                      {t('transfer.connectAction')}
                    </Button>
                    <ImageQrButton
                      onDetect={(scanned) => {
                        const error = submitAnswer(scanned);
                        if (error) {
                          toast.error(error);
                        }
                      }}
                    />
                  </div>
                </form>
              </CardContent>
            </Card>
          </div>
        )}

        {session.phase === 'waiting-connect' && fullAnswerCode && (
          <Card className="max-w-xl">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <QrCodeIcon className="size-4 text-brand" />
                {t('transfer.answerReadyTitle')}
              </CardTitle>
              <CardDescription>{t('transfer.answerReadyDescription')}</CardDescription>
            </CardHeader>
            <CardContent className="grid gap-4">
              {answerQr?.ok ? (
                <div className="grid gap-2">
                  <div className={cn('w-full', answerQr.qr.version > DENSE_VERSION ? 'max-w-80' : 'max-w-64')}>
                    <QrCodeView qr={answerQr.qr} label={t('transfer.answerQrLabel')} />
                  </div>
                  {answerQr.qr.version > DENSE_VERSION && (
                    <p className="text-xs text-muted-foreground">{t('transfer.denseQrHint')}</p>
                  )}
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">{t('transfer.qrTooDense')}</p>
              )}

              <div className="flex flex-wrap items-center gap-3">
                <CopyButton
                  value={fullAnswerCode}
                  label={t('transfer.copyAnswerCode')}
                  done={t('transfer.answerCopied')}
                />
                <span className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
                  <LoaderCircleIcon className="size-4 animate-spin text-brand motion-reduce:animate-none" />
                  {t('transfer.waitingPeer')}
                </span>
              </div>

              {session.localCandidateCount === 0 && (
                <Note tone="warning" icon={TriangleAlertIcon}>
                  <p>{t('transfer.noLocalCandidates')}</p>
                </Note>
              )}

              {session.slowConnect && (
                <Note tone="warning" icon={TriangleAlertIcon}>
                  <p>{t('transfer.slowConnectHint')}</p>
                </Note>
              )}
            </CardContent>
          </Card>
        )}

        {session.phase === 'connecting' && (
          <Card className="max-w-xl">
            <CardContent className="grid gap-4 py-6">
              <div className="flex items-center gap-3">
                <LoaderCircleIcon className="size-5 animate-spin text-brand motion-reduce:animate-none" />
                <p className="text-sm font-medium">{t('transfer.connecting')}</p>
              </div>
              {session.slowConnect && (
                <Note tone="warning" icon={TriangleAlertIcon}>
                  <p>{t('transfer.slowConnectHint')}</p>
                </Note>
              )}
            </CardContent>
          </Card>
        )}

        {session.phase === 'failed' && (
          <div className="grid max-w-2xl gap-6">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <TriangleAlertIcon className="size-4 text-brand" />
                  {t('transfer.failedTitle')}
                </CardTitle>
                <CardDescription>
                  {session.failureReason
                    ? t(`transfer.failure.${session.failureReason}`)
                    : t('transfer.failure.iceFailed')}
                </CardDescription>
              </CardHeader>
              <CardContent className="grid gap-4">
                <ul className="grid list-disc gap-1.5 pl-5 text-sm text-muted-foreground">
                  <li>{t('transfer.help.troubleshoot1')}</li>
                  <li>{t('transfer.help.troubleshoot2')}</li>
                  <li>{t('transfer.help.troubleshoot3')}</li>
                </ul>
                <div className="flex flex-wrap gap-2">
                  <Button onClick={() => void startAsInitiator()}>
                    <RefreshCwIcon data-icon="inline-start" />
                    {t('transfer.retry')}
                  </Button>
                  <Button variant="outline" onClick={disconnectSession}>
                    {t('transfer.back')}
                  </Button>
                </div>
              </CardContent>
            </Card>
            <EnvironmentCheckCard defaultExpanded />
          </div>
        )}

        {session.phase === 'connected' && (
          <>
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="inline-flex items-center gap-2 rounded-full bg-brand/10 px-3 py-1 font-medium text-foreground">
                <span className="size-2 rounded-full bg-brand" aria-hidden="true" />
                {t('transfer.connectedBadge')}
              </span>
              <span className="text-muted-foreground">{t('transfer.connectedNote')}</span>
            </div>
            <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)]">
              <SendPanel activeTransfer={session.activeTransfer} queuedFiles={session.queuedFiles} />
              <TransferHistoryCard items={session.items} />
            </div>
          </>
        )}

        {session.phase === 'disconnected' && (
          <Note icon={UnplugIcon}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p>{t('transfer.disconnectedNote')}</p>
              <Button size="sm" variant="outline" onClick={() => void startAsInitiator()}>
                <RefreshCwIcon data-icon="inline-start" />
                {t('transfer.reconnect')}
              </Button>
            </div>
          </Note>
        )}

        {session.phase !== 'connected' && session.items.length > 0 && <TransferHistoryCard items={session.items} />}
      </div>
    </ToolPage>
  );
}
