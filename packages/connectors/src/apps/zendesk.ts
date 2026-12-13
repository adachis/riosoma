import { RestEndpoint } from '@riosoma/contracts';
import type { AppObject, AppPreset } from './types.js';

// List endpoints page by cursor: page[size] asks for a page, links.next holds the next address,
// and it is null once meta.has_more is false.  A one-record probe reads a single page instead.
const listEndpoint = (name: string, size = 100) =>
  RestEndpoint.parse({
    name,
    path: `/api/v2/${name}.json`,
    records: name,
    query: [{ name: 'page[size]', value: String(size) }],
    paging: size === 1 ? { style: 'none' } : { style: 'next-url', nextPath: 'links.next' },
  });

// Client credentials use the role of the Zendesk user who created the OAuth client.
const listObject = (name: string): AppObject => ({
  name,
  labelMessageId: `sources.app.zendesk.${name}`,
  key: 'id',
  permission: 'agent',
  endpoint: listEndpoint(name),
});

// The incremental export starts at start_time=0 and reports end_of_stream once it reaches the
// present.  The first request carries start_time; each later request follows the after_url the
// answer offers, which holds only the cursor.  Deleted tickets arrive with status "deleted" and
// are left out of the copy.  Custom fields become columns named by their ticket field's ID, not its
// title: a title can be deleted and reused by another field, which would file that field's values
// into the first field's saved column.  An ID stays put through a rename, so a renamed field keeps
// its column and a deleted field's column is never filled from a different field.  The current
// title travels as the column's label, so a new field takes the name people know while matching
// stays by the ID.  Dropdown and multi-select values are still shown as their option names.
const tickets: AppObject = {
  name: 'tickets',
  labelMessageId: 'sources.app.zendesk.tickets',
  key: 'id',
  permission: 'agent',
  endpoint: RestEndpoint.parse({
    name: 'tickets',
    path: '/api/v2/incremental/tickets/cursor.json',
    query: [{ name: 'start_time', value: '0' }],
    records: 'tickets',
    paging: { style: 'next-url', nextPath: 'after_url' },
  }),
  drop: { path: 'status', values: ['deleted'] },
  projection: {
    definitions: {
      path: '/api/v2/ticket_fields.json',
      records: 'ticket_fields',
      id: 'id',
      query: [{ name: 'page[size]', value: '100' }],
      paging: { style: 'next-url', nextPath: 'links.next' },
      // The field list also holds system fields (Subject, Status, Priority), which Zendesk marks
      // removable false and which already arrive as the lowercase keep columns.  Only custom
      // fields become their own columns, so no duplicate capitalized column stays empty.
      exclude: { path: 'removable', values: [false] },
    },
    member: 'custom_fields',
    id: 'id',
    // The column name is the field's stable ID, so a rename keeps the column and a reused title
    // never moves another field's values into a deleted field's saved column.  The title is the
    // column's label: what a new field is called and what the column picker shows.
    label: 'id',
    labelFrom: 'title',
    fallback: 'id',
    value: {
      options: {
        path: 'value',
        definitions: 'custom_field_options',
        value: 'value',
        name: 'name',
        separator: ', ',
      },
    },
    // A ticket can still carry a value for a field whose definition was deleted; leave it out.
    unknown: 'skip',
    keep: [
      'id',
      'url',
      'external_id',
      'created_at',
      'updated_at',
      'type',
      'subject',
      'description',
      'priority',
      'status',
      'recipient',
      'requester_id',
      'submitter_id',
      'assignee_id',
      'organization_id',
      'group_id',
      'collaborator_ids',
      'follower_ids',
      'email_cc_ids',
      'forum_topic_id',
      'problem_id',
      'has_incidents',
      'is_public',
      'due_at',
      'tags',
      'satisfaction_rating',
      'sharing_agreement_ids',
      'followup_ids',
      'ticket_form_id',
      'brand_id',
      'via',
    ],
  },
};

export const zendesk: AppPreset = {
  catalog: {
    id: 'zendesk',
    name: 'Zendesk',
    settings: [
      {
        key: 'subdomain',
        required: true,
        type: 'address',
        domain: 'zendesk.com',
        allowBareName: true,
        subdomainRequired: true,
        labelMessageId: 'sources.app.zendesk.subdomainLabel',
        helpMessageId: 'sources.app.zendesk.subdomainHelp',
        requiredMessageId: 'sources.app.zendesk.subdomainRequired',
        invalidMessageId: 'sources.app.zendesk.subdomainInvalid',
        addressMessageIds: {
          invalid: 'sources.app.zendesk.subdomainInvalid',
          https: 'sources.app.zendesk.subdomainHttps',
          host: 'sources.app.zendesk.subdomainHost',
          credentials: 'sources.app.zendesk.subdomainCredentials',
          port: 'sources.app.zendesk.subdomainPort',
          path: 'sources.app.zendesk.subdomainPath',
          query: 'sources.app.zendesk.subdomainQuery',
          fragment: 'sources.app.zendesk.subdomainFragment',
        },
      },
      {
        key: 'clientId',
        required: true,
        type: 'text',
        maxLength: 255,
        pattern: '\\S',
        labelMessageId: 'sources.app.zendesk.clientIdLabel',
        helpMessageId: 'sources.app.zendesk.clientIdHelp',
        requiredMessageId: 'sources.app.zendesk.clientIdRequired',
        invalidMessageId: 'sources.app.zendesk.clientIdInvalid',
      },
    ],
    secret: {
      name: 'clientSecret',
      labelMessageId: 'sources.app.zendesk.clientSecretLabel',
      helpMessageId: 'sources.app.zendesk.secretHelp',
      deniedMessageId: 'sources.app.zendesk.deniedClient',
    },
    keyUrl:
      'https://developer.zendesk.com/documentation/authentication/oauth-migration/#setting-up-an-oauth-client',
    retiredSignIn: {
      setting: 'email',
      replacedBy: 'clientId',
      secrets: ['password'],
      reconnectMessageId: 'sources.app.zendesk.reconnect',
    },
  },
  target: {
    address: { setting: 'subdomain', domain: 'zendesk.com' },
    auth: {
      method: 'oauth-client',
      grant: 'client_credentials',
      tokenUrl: '{setting:subdomain}/oauth/tokens',
      clientId: '{setting:clientId}',
      clientAuth: 'body',
      scope: 'read',
    },
    // Incremental exports allow ten requests a minute.  This pace keeps every object under that
    // limit, and the transport waits out each 429's Retry-After before trying again.
    requestsPerSecond: 10 / 60,
  },
  objects: [
    tickets,
    listObject('users'),
    listObject('organizations'),
    listObject('groups'),
    listObject('ticket_fields'),
    // Ticket forms arrive as one complete answer (at most 300) and have no cursor pagination.
    {
      ...listObject('ticket_forms'),
      endpoint: RestEndpoint.parse({
        name: 'ticket_forms',
        path: '/api/v2/ticket_forms.json',
        records: 'ticket_forms',
        paging: { style: 'none' },
      }),
    },
    listObject('brands'),
    listObject('macros'),
    listObject('views'),
    listObject('satisfaction_ratings'),
    listObject('ticket_metrics'),
  ],
  // Start with one user record.  A restricted role can still prove access on the objects it can read.
  test: { name: 'users', key: 'id', permission: 'agent', endpoint: listEndpoint('users', 1) },
  // The incremental export's end_of_stream ends the ticket read even when a cursor is offered.
  lastPage: { path: 'end_of_stream', value: true },
};
