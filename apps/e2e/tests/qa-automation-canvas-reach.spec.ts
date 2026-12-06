import { expect, test } from '../accessibility';
import { createDatabase, labelName, openTable, signIn } from '../helpers';

test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 680 } });

test('opens the step menu below a tall trigger in the automation canvas', async ({ page }) => {
  await signIn(page);
  const database = await createDatabase(page, 'Canvas reach', [
    { name: 'Requests', fields: [{ name: 'Name', type: 'text' }] },
  ]);
  await openTable(page, database, 'Requests');
  await page.getByRole('button', { name: 'Add an automation' }).click();
  const trigger = page.getByRole('region', { name: 'When', exact: true });
  await trigger.getByRole('button', { name: /When$/ }).click();
  await page.getByRole('option', { name: labelName('A record is updated'), exact: true }).click();

  const canvas = page.getByRole('region', { name: 'Automation canvas', exact: true });
  const addStep = canvas.getByRole('button', { name: 'Add a step', exact: true });
  const canvasBox = (await canvas.boundingBox())!;
  const buttonBox = (await addStep.boundingBox())!;
  expect(buttonBox.y).toBeGreaterThanOrEqual(canvasBox.y + canvasBox.height);

  await addStep.click();
  await expect(page.getByRole('menuitem', { name: labelName('Find records'), exact: true })).toBeVisible();
});
