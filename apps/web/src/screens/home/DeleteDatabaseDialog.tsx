import { useLingui } from '@lingui/react/macro';
import type { DatabaseSummary } from '@riosoma/contracts';
import { toast } from '@riosoma/ui';
import type { QueryClient } from '@tanstack/react-query';
import { prefetchTrashWindow, useTrashPhrase, useTrashWindowFor } from '../../features/retention/window';
import { ConfirmDialog } from '../../shell/ConfirmDialog';

export function prepareDeleteDatabase(client: QueryClient, databaseId: string): Promise<void> {
  return prefetchTrashWindow(client, databaseId);
}

export function DeleteDatabaseDialog({
  database,
  onClose,
  onConfirm,
  errorText,
}: {
  database: DatabaseSummary;
  onClose(): void;
  onConfirm(database: DatabaseSummary): Promise<void>;
  errorText(error: Error | null): string | undefined;
}) {
  const { t } = useLingui();
  const trash = useTrashPhrase(useTrashWindowFor(database.id));
  return (
    <ConfirmDialog
      isOpen
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t({ id: 'home.delete.title', message: `Delete ${database.name}?` })}
      message={t({
        id: 'home.delete.body',
        message: `It's deleted for everyone it's shared with.  You can restore it from the trash ${trash}.`,
      })}
      confirmLabel={t({ id: 'home.card.delete', message: 'Delete database' })}
      tone="danger"
      onConfirm={async () => {
        try {
          await onConfirm(database);
        } catch (error) {
          // The dialog stays open on failure, so say why before the person tries again.
          toast.show({ title: errorText(error instanceof Error ? error : null), tone: 'danger' });
          throw error;
        }
      }}
    />
  );
}
