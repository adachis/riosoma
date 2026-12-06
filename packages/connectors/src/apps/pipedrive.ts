import { RestEndpoint } from '@riosoma/contracts';
import type { AppObject, AppPreset } from './types.js';

type PipedriveObject = Extract<AppObject, { endpoint: RestEndpoint }>;

const v2 = (path: string, query: RestEndpoint['query'] = []) =>
  RestEndpoint.parse({
    name: path,
    path: `/api/v2/${path}`,
    query: [{ name: 'limit', value: '500' }, ...query],
    records: 'data',
    paging: { style: 'cursor', cursorPath: 'additional_data.next_cursor', param: 'cursor' },
  });

const offset = (limit: number, flat = false): RestEndpoint['paging'] => ({
  style: 'offset',
  offsetParam: 'start',
  limitParam: 'limit',
  limit,
  continuation: (flat
    ? ['additional_data.pagination', 'additional_data']
    : ['additional_data.pagination']
  ).map((path) => ({
    morePath: `${path}.more_items_in_collection`,
    offsetPath: `${path}.next_start`,
  })),
});

const list = (name: string, path: string, permission: string, limit?: number): PipedriveObject => ({
  name,
  key: 'id',
  permission,
  permissionMessageId: permissionMessageId(name, permission),
  emptyRecords: true,
  endpoint: RestEndpoint.parse({
    name,
    path,
    records: 'data',
    paging: limit ? offset(limit) : { style: 'none' },
  }),
});

const cursorList = (name: string, permission: string, path = name): PipedriveObject => ({
  ...list(name, `/api/v2/${path}`, permission),
  endpoint: { ...v2(path), name },
});

/** v2 field definitions key on field_code; they carry no id. */
const fieldList = (name: string, permission: string): PipedriveObject => ({
  ...cursorList(name, permission),
  key: 'field_code',
});

const custom = (object: PipedriveObject, fields: string, atRoot = false): PipedriveObject => ({
  ...object,
  values: {
    member: 'custom_fields',
    customFields: {
      endpoint: v2(fields),
      id: 'field_code',
      name: 'field_name',
      pattern: '^[0-9a-f]{40}$',
      atRoot,
    },
  },
});

const planMessageIds: Readonly<Record<string, string>> = {
  'projects:read': 'projectsAccess',
  'goals:read': 'goalsAccess',
  'mail:read': 'mailAccess',
};
const permissionMessageId = (name: string, permission: string) => {
  const message = name === 'dealInstallments' ? 'installmentsAccess' : planMessageIds[permission];
  return message ? `sources.app.pipedrive.${message}` : undefined;
};

const contacts = 'contacts:read';
const sales = 'deals:read';
const activity = 'activities:read';
const projectsAccess = 'projects:read';
const mail = 'mail:read';
const persons = cursorList('persons', contacts);
const notes = list('notes', '/v1/notes', sales, 100);
const activeDeals = cursorList('deals', sales);
const archivedDeals = cursorList('archivedDeals', sales, 'deals/archived');
const activeProjects = cursorList('projects', projectsAccess);
const archivedProjects = cursorList('archivedProjects', projectsAccess, 'projects/archived');
const products = cursorList('products', 'products:read');
const organizations = cursorList('organizations', contacts);
const boards = list('projectBoards', '/api/v2/boards', projectsAccess);
const users = list('users', '/v1/users', 'users:read');
const roles = list('roles', '/v1/roles', 'admin', 100);
const permissionSets = list('permissionSets', '/v1/permissionSets', 'admin');
const mailThreads = ['inbox', 'drafts', 'sent', 'archive'].map((folder) => {
  const object = list(`mailThreads/${folder}`, '/v1/mailbox/mailThreads', mail, 100);
  return { ...object, endpoint: { ...object.endpoint, query: [{ name: 'folder', value: folder }] } };
});
const leads = (name: string, path: string) => {
  const object = list(name, path, 'leads:read', 100);
  return custom(
    { ...object, endpoint: { ...object.endpoint, paging: offset(100, true) } },
    'dealFields',
    true,
  );
};
const goals = list('goals', '/v1/goals/find', 'goals:read');
const phases = list('projectPhases', '/api/v2/phases', projectsAccess);
const relationships = list('organizationRelationships', '/v1/organizationRelationships', contacts);
const related = (
  object: PipedriveObject,
  parents: PipedriveObject[],
  options: Omit<NonNullable<PipedriveObject['parents']>, 'endpoints' | 'id'> = {},
): PipedriveObject => ({
  ...object,
  parents: { endpoints: parents.map(({ endpoint }) => endpoint), id: 'id', ...options },
});

const withParentParam = (object: PipedriveObject, name: string): PipedriveObject => ({
  ...object,
  endpoint: {
    ...object.endpoint,
    query: [...object.endpoint.query, { name, value: '{parent}' }],
  },
});

const linked = (
  object: PipedriveObject,
  parents: PipedriveObject[],
  column: string,
  keyParts: readonly string[],
) => related({ ...object, key: 'link_id' }, parents, { link: { column, keyParts } });

export const pipedrive: AppPreset = {
  catalog: {
    id: 'pipedrive',
    name: 'Pipedrive',
    settings: [],
    secret: {
      name: 'apiKey',
      helpMessageId: 'sources.app.pipedrive.tokenHelp',
      deniedMessageId: 'sources.app.pipedrive.deniedToken',
    },
    connect: { provider: 'pipedrive' },
    keyUrl: 'https://app.pipedrive.com/settings/api',
  },
  // A connected account reads the company's own host, where v1 lives under /api.  The key
  // target below keeps the api.pipedrive.com paths exactly as they were.
  connected: {
    address: { accountValue: 'apiDomain', domain: 'pipedrive.com' },
    paths: [{ from: '/v1/', to: '/api/v1/' }],
  },
  target: {
    address: 'https://api.pipedrive.com',
    auth: { method: 'header', name: 'x-api-token' },
    // The lowest API token burst limit is 20 requests per two seconds.  Five per second leaves room.
    // https://pipedrive.readme.io/docs/core-api-concepts-rate-limiting
    requestsPerSecond: 5,
  },
  response: { code: 'success', success: true, message: 'error', denied: [] },
  // Pipedrive uses 415 for disabled features and 404 for unavailable resources.
  permissionDenied: { statuses: [404, 415] },
  objects: [
    custom(persons, 'personFields'),
    custom(organizations, 'organizationFields'),
    custom(activeDeals, 'dealFields'),
    custom(cursorList('activities', 'activities:read, admin'), 'activityFields'),
    custom(products, 'productFields'),
    cursorList('pipelines', sales),
    cursorList('stages', sales),
    custom(archivedDeals, 'dealFields'),
    leads('leads', '/v1/leads'),
    leads('archivedLeads', '/v1/leads/archived'),
    list('leadLabels', '/v1/leadLabels', 'leads:read'),
    notes,
    users,
    list('files', '/v1/files', 'deals:read, activities:read, contacts:read', 100),
    list('callLogs', '/v1/callLogs', 'phone-integration', 50),
    { ...goals, endpoint: { ...goals.endpoint, records: 'data.goals' } },
    custom(activeProjects, 'projectFields'),
    custom(archivedProjects, 'projectFields'),
    cursorList('tasks', projectsAccess),
    boards,
    cursorList('projectTemplates', projectsAccess),
    list('filters', '/v1/filters', 'deals:read, activities:read, contacts:read'),
    list('activityTypes', '/v1/activityTypes', activity),
    list('legacyTeams', '/v1/legacyTeams', 'users:read'),
    roles,
    permissionSets,
    { ...list('webhooks', '/v1/webhooks', 'admin'), omit: ['http_auth_user', 'http_auth_password'] },
    { ...list('billingAddOns', '/v1/billing/subscriptions/addons', 'users:read'), key: 'code' },
    { ...list('leadSources', '/v1/leadSources', 'leads:read'), key: 'name' },
    { ...list('currencies', '/v1/currencies', 'base'), key: 'code' },
    fieldList('activityFields', 'admin'),
    fieldList('dealFields', sales),
    fieldList('personFields', contacts),
    fieldList('organizationFields', contacts),
    fieldList('productFields', 'products:read'),
    fieldList('projectFields', projectsAccess),
    list('leadFields', '/v1/leadFields', 'leads:read', 100),
    list('noteFields', '/v1/noteFields', sales),
    ...mailThreads,
    related(cursorList('productVariations', 'products:read', 'products/{parent}/variations'), [products], {
      columns: ['product_id', 'name'],
    }),
    related(withParentParam(phases, 'board_id'), [boards], { columns: ['board_id', 'name'] }),
    related(
      withParentParam(cursorList('dealProducts', 'products:read, deals:read', 'deals/products'), 'deal_ids'),
      [activeDeals, archivedDeals],
      { batchSize: 100, columns: ['deal_id', 'product_id', 'quantity', 'item_price', 'currency'] },
    ),
    related(
      withParentParam(cursorList('dealInstallments', sales, 'deals/installments'), 'deal_ids'),
      [activeDeals, archivedDeals],
      { batchSize: 100, columns: ['deal_id', 'amount', 'billing_date'] },
    ),
    related(list('dealDiscounts', '/api/v2/deals/{parent}/discounts', sales), [activeDeals, archivedDeals], {
      columns: ['deal_id', 'type', 'amount'],
    }),
    related(
      list('dealParticipants', '/v1/deals/{parent}/participants', sales, 100),
      [activeDeals, archivedDeals],
      { columns: ['related_item_id', 'person_id.value'] },
    ),
    related(
      list('projectGroups', '/v1/projects/{parent}/groups', projectsAccess),
      [activeProjects, archivedProjects],
      { link: { column: 'project_id' }, columns: ['name'] },
    ),
    linked(
      list('projectPlanItems', '/v1/projects/{parent}/plan', projectsAccess),
      [activeProjects, archivedProjects],
      'project_id',
      ['item_type', 'item_id'],
    ),
    related({ ...list('noteComments', '/v1/notes/{parent}/comments', sales, 100), key: 'uuid' }, [notes], {
      columns: ['content', 'add_time', 'update_time'],
    }),
    related(withParentParam(relationships, 'org_id'), [organizations], {
      distinct: true,
      columns: ['rel_owner_org_id.value', 'rel_linked_org_id.value', 'type'],
    }),
    related(list('mailMessages', '/v1/mailbox/mailThreads/{parent}/mailMessages', mail), mailThreads, {
      columns: ['mail_thread_id', 'subject', 'snippet'],
    }),
    linked(
      cursorList('dealFollowers', sales, 'deals/{parent}/followers'),
      [activeDeals, archivedDeals],
      'deal_id',
      ['user_id'],
    ),
    linked(cursorList('personFollowers', contacts, 'persons/{parent}/followers'), [persons], 'person_id', [
      'user_id',
    ]),
    linked(
      cursorList('organizationFollowers', contacts, 'organizations/{parent}/followers'),
      [organizations],
      'org_id',
      ['user_id'],
    ),
    linked(
      cursorList('productFollowers', 'products:read', 'products/{parent}/followers'),
      [products],
      'product_id',
      ['user_id'],
    ),
    linked(
      cursorList('userFollowers', 'users:read', 'users/{parent}/followers'),
      [users],
      'followed_user_id',
      ['user_id'],
    ),
    linked(list('roleAssignments', '/v1/roles/{parent}/assignments', 'admin', 100), [roles], 'role_id', [
      'user_id',
    ]),
    linked(
      list('permissionSetAssignments', '/v1/permissionSets/{parent}/assignments', 'admin', 100),
      [permissionSets],
      'permission_set_id',
      ['user_id'],
    ),
  ],
  test: {
    name: 'account',
    key: 'id',
    singleRecord: true,
    endpoint: RestEndpoint.parse({ name: 'account', path: '/v1/users/me' }),
  },
};
