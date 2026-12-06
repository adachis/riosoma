import { useLingui } from '@lingui/react/macro';
import {
  SourceReport,
  type AppCatalogEntry,
  type ReportField,
  type ReportSetupOperation,
  type ReportSetupResult,
} from '@riosoma/contracts';
import { Banner, Button, FilterableList, ListBoxItem, Select, TextField } from '@riosoma/ui';
import { useLayoutEffect, useRef, useState } from 'react';
import { useServerMessage } from '../../../messages/useServerMessage';
import { errorInfo } from '../../setup/useSetup';

type FieldList = Extract<ReportSetupResult, { kind: 'fields' }>;
type Accounts = Extract<ReportSetupResult, { kind: 'accounts' }>['accounts'];

export function AppReportFields({
  catalog,
  accountId,
  reports,
  onReports,
  onAccount,
  canRead,
  canListAccounts,
  isDisabled,
  load,
}: {
  catalog: NonNullable<AppCatalogEntry['report']>;
  accountId: string | undefined;
  reports: SourceReport[];
  onReports(reports: SourceReport[]): void;
  onAccount(value: string): void;
  canRead: boolean;
  canListAccounts: boolean;
  isDisabled: boolean;
  load(action: ReportSetupOperation, signal: AbortSignal): Promise<ReportSetupResult>;
}) {
  const { t, i18n } = useLingui();
  const message = useServerMessage();
  const removeLabel = (name: string) => t({ id: 'sources.report.remove', message: `Remove ${name}` });
  const [fields, setFields] = useState<FieldList>();
  const [accounts, setAccounts] = useState<Accounts>();
  const [level, setLevel] = useState(catalog.levels?.[0]?.value);
  const [name, setName] = useState('');
  const [dimensions, setDimensions] = useState<string[]>([]);
  const [metrics, setMetrics] = useState<string[]>([]);
  const [pending, setPending] = useState<ReportSetupOperation['kind']>();
  const [failure, setFailure] = useState<string>();
  // Where loaded fields belong to the account, as a property's custom dimensions do, another
  // account starts over instead of offering the previous one's dimensions and metrics.
  const [fieldsAccount, setFieldsAccount] = useState(accountId);
  if (fieldsAccount !== accountId) {
    setFieldsAccount(accountId);
    if (catalog.accountFields) {
      setFields(undefined);
      setLevel(catalog.levels?.[0]?.value);
      setDimensions([]);
      setMetrics([]);
    }
  }
  const request = useRef<{ kind: ReportSetupOperation['kind']; controller: AbortController } | null>(null);
  useLayoutEffect(
    () => () => {
      request.current?.controller.abort();
      request.current = null;
    },
    [],
  );
  useLayoutEffect(
    () => () => {
      if (request.current?.kind === 'fields' || request.current?.kind === 'validate')
        request.current.controller.abort();
    },
    [accountId],
  );

  const draft = SourceReport.safeParse({ name, level, dimensions, metrics });
  const disabled = Boolean(pending) || isDisabled;
  const nameUsed = reports.some((report) => report.name === name.trim());

  async function run(action: ReportSetupOperation) {
    const controller = new AbortController();
    const current = { kind: action.kind, controller };
    request.current = current;
    setPending(action.kind);
    setFailure(undefined);
    try {
      const result = await load(action, controller.signal);
      if (controller.signal.aborted) return;
      if (result.kind === 'fields') setFields(result);
      if (result.kind === 'accounts') setAccounts(result.accounts);
      if (result.kind === 'validate' && action.kind === 'validate') {
        onReports([...reports, action.report]);
        setName('');
        setDimensions([]);
        setMetrics([]);
      }
    } catch (error) {
      if (!controller.signal.aborted)
        setFailure(
          errorInfo(error)?.key ?? (error instanceof Error ? error.message : 'sources.report.response'),
        );
    } finally {
      if (request.current === current) {
        request.current = null;
        setPending(undefined);
      }
    }
  }

  function items(fields: ReportField[], selected: string[], max: number) {
    return fields.map((field) => ({
      id: field.name,
      name: field.label ?? field.name,
      description: field.description,
      isDisabled: selected.length >= max && !selected.includes(field.name),
    }));
  }

  return (
    <div className="rio-sources__group">
      {catalog.accountPicker ? (
        <>
          <Button
            isDisabled={!canListAccounts || disabled}
            isPending={pending === 'accounts'}
            onPress={() => void run({ kind: 'accounts' })}
          >
            {t({ id: 'sources.report.findAccounts', message: 'List Google Ads accounts' })}
          </Button>
          {accounts?.length ? (
            <Select
              label={t({ id: 'sources.report.chooseAdsAccount', message: 'Choose a Google Ads account' })}
              isDisabled={disabled}
              onSelectionChange={(key) => {
                if (key !== null) onAccount(String(key));
              }}
            >
              {accounts.map(({ value, label }) => (
                <ListBoxItem key={value} id={value}>
                  {label}
                </ListBoxItem>
              ))}
            </Select>
          ) : accounts ? (
            <Banner tone="warning">
              {t({
                id: 'sources.report.noAccounts',
                message: 'No readable advertising accounts were found.',
              })}
            </Banner>
          ) : null}
        </>
      ) : null}
      <fieldset className="rio-sources__group">
        <legend>{t({ id: 'sources.report.custom', message: 'Custom reports' })}</legend>
        {reports.length ? (
          <ul>
            {reports.map((report) => (
              <li key={report.name}>
                {report.name}{' '}
                <Button
                  isDisabled={disabled}
                  onPress={() => onReports(reports.filter((item) => item !== report))}
                >
                  {removeLabel(report.name)}
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
        {catalog.levels ? (
          <Select
            label={t({ id: 'sources.report.level', message: 'Report level' })}
            isDisabled={disabled}
            selectedKey={level ?? null}
            onSelectionChange={(key) => {
              setLevel(key === null ? undefined : String(key));
              setFields(undefined);
              setDimensions([]);
              setMetrics([]);
              setFailure(undefined);
            }}
          >
            {catalog.levels.map(({ value, labelMessageId }) => (
              <ListBoxItem key={value} id={value}>
                {i18n._(labelMessageId)}
              </ListBoxItem>
            ))}
          </Select>
        ) : null}
        <Button
          isDisabled={!canRead || disabled || reports.length >= 20}
          isPending={pending === 'fields'}
          onPress={() => void run({ kind: 'fields', level })}
        >
          {t({ id: 'sources.report.loadFields', message: 'Load report fields' })}
        </Button>
        {fields ? (
          <>
            <TextField
              label={t({ id: 'sources.report.name', message: 'Report name' })}
              value={name}
              onChange={setName}
              maxLength={120}
              isDisabled={disabled}
              isInvalid={nameUsed}
              errorMessage={nameUsed ? message('sources.report.nameUsed') : undefined}
            />
            <p>
              {t({
                id: 'sources.report.daily',
                message: 'Every report includes the date and any required account-level identifiers.',
              })}
            </p>
            {fields.dimensions.length ? (
              <FilterableList
                label={t({ id: 'sources.report.dimensions', message: 'Dimensions' })}
                items={items(
                  fields.dimensions,
                  dimensions,
                  catalog.levels?.find(({ value }) => value === level)?.maxDimensions ?? 7,
                )}
                selectionMode="multiple"
                selectedKeys={dimensions}
                keepSelectedVisible
                isDisabled={disabled}
                onSelectionChange={(keys) => setDimensions([...keys].map(String))}
              />
            ) : null}
            <FilterableList
              label={t({ id: 'sources.report.metrics', message: 'Metrics' })}
              items={items(fields.metrics, metrics, 10)}
              selectionMode="multiple"
              selectedKeys={metrics}
              keepSelectedVisible
              isDisabled={disabled}
              onSelectionChange={(keys) => setMetrics([...keys].map(String))}
            />
            <Button
              isDisabled={!draft.success || nameUsed || disabled || !canRead || reports.length >= 20}
              isPending={pending === 'validate'}
              onPress={() => {
                if (draft.success) void run({ kind: 'validate', report: draft.data });
              }}
            >
              {t({ id: 'sources.report.add', message: 'Add report' })}
            </Button>
          </>
        ) : null}
        {failure ? <Banner tone="danger">{message(failure)}</Banner> : null}
      </fieldset>
    </div>
  );
}
