import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { registerAppCatalog, SourceConnection, SourceCreate } from '@riosoma/contracts';
import { parse } from '../http/validate.js';
import { checkSecrets, retiresZendeskToken } from './store.js';

describe('app source request validation', () => {
  registerAppCatalog([
    {
      id: 'validation-example',
      name: 'Example',
      settings: [
        {
          key: 'account',
          required: true,
          type: 'address',
          domain: 'example.test',
          labelMessageId: 'sources.app.settingRequired',
          helpMessageId: 'sources.app.address',
        },
        {
          key: 'region',
          required: true,
          type: 'choice',
          values: ['us', 'eu'],
          labelMessageId: 'sources.app.settingRequired',
          helpMessageId: 'sources.app.settingInvalid',
        },
      ],
      secret: {
        name: 'password',
        helpMessageId: 'sources.app.secretMissing',
        deniedMessageId: 'sources.app.authenticate',
      },
      keyUrl: 'https://example.test/settings',
    },
  ]);
  it.each([
    [{ kind: 'app', app: 'missing', settings: {} }, 'connection.app', 'sources.app.unknown'],
    [
      { kind: 'app', app: 'hubspot', settings: { extra: 'value' } },
      'connection.settings.extra',
      'sources.app.undeclaredSetting',
    ],
  ])('preserves the app message and field for %s', (connection, field, messageKey) => {
    expect(() => parse(SourceCreate, { name: 'CRM', connection, secrets: {} })).toThrowError(
      expect.objectContaining({
        code: 'validation_failed',
        messageKey,
        fields: { [field]: messageKey },
      }),
    );
  });

  it.each([
    [{}, 'connection.settings.account', 'sources.app.settingRequired'],
    [
      { account: 'https://elsewhere.test', region: 'us' },
      'connection.settings.account',
      'sources.app.address',
    ],
    [
      { account: 'https://example.test', region: 'other' },
      'connection.settings.region',
      'sources.app.settingInvalid',
    ],
  ])('preserves preset setting validation for %s', (settings, field, messageKey) => {
    let error: unknown;
    try {
      parse(SourceCreate, {
        name: 'CRM',
        connection: { kind: 'app', app: 'validation-example', settings },
        secrets: {},
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ code: 'validation_failed', messageKey, fields: { [field]: messageKey } });
  });

  it('keeps arbitrary custom validation messages out of request errors', () => {
    const schema = z.string().superRefine((_value, ctx) => {
      ctx.addIssue({ code: 'custom', message: 'sources.app.untrusted' });
    });
    expect(() => parse(schema, 'value')).toThrowError(
      expect.objectContaining({
        messageKey: 'errors.validationFailed',
        fields: { _: 'validation.custom' },
      }),
    );
  });

  it.each(['hubspot', 'pipedrive'])('names a missing app key before executing %s', (app) => {
    const connection = SourceConnection.parse({ kind: 'app', app });
    expect(() => checkSecrets(connection, {})).toThrowError(
      expect.objectContaining({ code: 'validation_failed', messageKey: 'sources.app.secretMissing' }),
    );
  });

  it('asks a saved Zendesk source to reconnect before requiring an OAuth client secret', () => {
    expect(() =>
      checkSecrets(
        {
          kind: 'app',
          app: 'zendesk',
          settings: { subdomain: 'https://sample.zendesk.com', email: 'agent@example.test' },
        },
        { password: 'old-credential' },
      ),
    ).toThrowError(
      expect.objectContaining({ code: 'validation_failed', messageKey: 'sources.app.zendesk.reconnect' }),
    );
  });

  it('drops a Zendesk API token only when the source moves to an OAuth client', () => {
    // Stored connections are never reparsed, so a legacy one keeps its email setting.
    const legacy: SourceConnection = {
      kind: 'app',
      app: 'zendesk',
      settings: { subdomain: 'https://sample.zendesk.com', email: 'agent@example.test' },
    };
    const oauth: SourceConnection = {
      kind: 'app',
      app: 'zendesk',
      settings: { subdomain: 'https://sample.zendesk.com', clientId: 'sample' },
    };
    expect(retiresZendeskToken(legacy, oauth)).toBe(true);
    expect(retiresZendeskToken(oauth, oauth)).toBe(false);
    expect(retiresZendeskToken(legacy, legacy)).toBe(false);
    // The save path merges stored secrets with the new ones, then drops the retired token.
    const secrets: Record<string, string> = { password: 'old-token', clientSecret: 'new-secret' };
    if (retiresZendeskToken(legacy, oauth)) delete secrets.password;
    expect(secrets).toEqual({ clientSecret: 'new-secret' });
    expect(() => checkSecrets(oauth, secrets)).not.toThrow();
  });
});
