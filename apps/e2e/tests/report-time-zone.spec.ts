import { expect, test } from '../accessibility';
import { createDatabase, openTable, signIn } from '../helpers';

test('keeps the typed time zone when focus scrolls the report form', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 390, height: 680 });
  await signIn(page);
  const database = await createDatabase(page, 'Report time zone', [
    { name: 'Orders', fields: [{ name: 'Name', type: 'text' }], records: [] },
  ]);
  await openTable(page, database, 'Orders');
  const gridView = page.getByRole('navigation', { name: 'Views' }).getByRole('button', {
    name: 'Grid',
    exact: true,
  });
  if (await gridView.isVisible()) await gridView.click();
  await page.getByRole('button', { name: 'More for Grid', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Scheduled reports' }).click();
  await page.getByRole('button', { name: 'Set up a report' }).click();

  const form = page.getByRole('dialog', { name: 'Set up a report' });
  const zone = form.getByRole('combobox', { name: 'Time zone', exact: true });
  const tokyo = page.getByRole('option', { name: 'Asia/Tokyo', exact: true });
  await expect(zone).not.toBeInViewport();
  // Select the offscreen input and let focus settle before native text insertion reveals the caret.
  await zone.evaluate(async (input: HTMLInputElement) => {
    input.select();
    input.focus();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });
  await page.keyboard.insertText('Asia/Tokyo');
  // WebKit inserts the text without revealing an offscreen field, so only the other engines scroll
  // the form here.  The typed value and its suggestion must hold in every engine.
  if (browserName !== 'webkit') await expect(zone).toBeInViewport();
  await expect(zone).toHaveValue('Asia/Tokyo');
  await expect(tokyo).toBeVisible();

  await zone.press('Escape');
  await expect(tokyo).toBeHidden();
  await expect(form).toBeVisible();

  await zone.fill('Asia/Tokyo');
  await expect(tokyo).toBeVisible();
  await form.getByText('Set up a report', { exact: true }).click();
  await expect(tokyo).toBeHidden();

  await zone.fill('Asia/Tokyo');
  await expect(tokyo).toBeVisible();
  await zone.hover();
  await page.mouse.wheel(0, -150);
  await expect(tokyo).toBeHidden();
});
