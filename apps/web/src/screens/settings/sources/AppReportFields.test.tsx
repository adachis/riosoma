import { setupI18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import type { ReportSetupOperation, ReportSetupResult, SourceReport } from '@riosoma/contracts';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiError } from '../../../api';
import { AppReportFields } from './AppReportFields';
import { patchTreeWalkerPreviousNode } from '../../../../../../packages/ui/src/test/tree-walker';

patchTreeWalkerPreviousNode();
afterEach(cleanup);

it('uses the available fields, keeps a rejected combination editable, and adds a validated report', async () => {
  const user = userEvent.setup();
  const i18n = setupI18n({
    locale: 'en-US',
    messages: { 'en-US': { 'sources.report.fields': 'Choose compatible dimensions and metrics.' } },
  });
  const onReports = vi.fn<(reports: SourceReport[]) => void>();
  let accepted = false;
  const load = vi.fn(async (action: ReportSetupOperation): Promise<ReportSetupResult> => {
    if (action.kind === 'fields')
      return {
        kind: 'fields',
        dimensions: [{ name: 'eventName', label: 'Event name' }],
        metrics: [
          { name: 'eventCount', label: 'Event count' },
          { name: 'sessions', label: 'Sessions' },
        ],
      };
    if (!accepted)
      throw new ApiError(400, {
        code: 'validation_failed',
        messageKey: 'sources.report.fields',
        userFault: true,
      });
    return { kind: 'validate' };
  });
  render(
    <I18nProvider i18n={i18n}>
      <AppReportFields
        catalog={{}}
        accountId="111"
        reports={[]}
        onReports={onReports}
        onAccount={vi.fn()}
        canRead
        canListAccounts={false}
        isDisabled={false}
        load={load}
      />
    </I18nProvider>,
  );
  await user.click(screen.getByRole('button', { name: 'Load report fields' }));
  fireEvent.change(await screen.findByRole('textbox', { name: 'Report name' }), {
    target: { value: 'My events' },
  });
  await user.click(screen.getByRole('option', { name: 'Event name' }));
  await user.click(screen.getByRole('option', { name: 'Sessions' }));
  await user.click(screen.getByRole('button', { name: 'Add report' }));
  expect(await screen.findByText('Choose compatible dimensions and metrics.')).toBeDefined();
  expect(onReports).not.toHaveBeenCalled();
  await user.click(screen.getByRole('option', { name: 'Sessions' }));
  await user.click(screen.getByRole('option', { name: 'Event count' }));
  accepted = true;
  await user.click(screen.getByRole('button', { name: 'Add report' }));
  expect(onReports).toHaveBeenCalledWith([
    { name: 'My events', dimensions: ['eventName'], metrics: ['eventCount'] },
  ]);
});
