---
id: app-sources
title: App sources
summary: Connect an app with a key or your account and sync its objects into tables.
area: data-sources
order: 18
level: simple
anchors: [sources.app.choose, sources.app.settings, sources.app.key, sources.app.createKey, sources.app.test]
sections: [sources.app.choose=adding-an-app, sources.app.settings=app-settings, sources.app.key=keys, sources.app.createKey=keys, sources.app.test=when-a-test-fails]
related: [connections, synced-tables]
---

An app source connects Riosoma to an app by name.  It lists the app's objects or reports and reads their rows for synced tables.  You do not need to write requests or queries.

## Adding an app

Open {{ui:settings.nav.sources}}, choose {{ui:sources.add}}, and choose an app under {{ui:sources.app.group}}.  Use {{ui:sources.app.filter}} to narrow a long list.  App names keep their original spelling.

Give the source a {{ui:sources.field.name}}, fill in its settings, enter its {{ui:sources.app.key}} or choose a {{ui:sources.app.account}}, choose who may sync from it, and use {{ui:sources.test}}.  After a passing test, choose {{ui:sources.save}}.  In a database, choose {{ui:synced.wizard.title}}, select the source, and pick an object.  You can also connect a new app inside that wizard, test it, and choose {{ui:synced.wizard.connectSave}} to pick objects immediately.

## App settings

Each app supplies its own labels, help, required settings, and allowed values.  Text settings can limit length and format.  Address settings require HTTPS on the app's domain, with no credentials, custom port, path, query parameters, or fragment.  Choice settings offer only the app's allowed values.  Errors appear while you fill in the form.

Changing apps before saving clears the settings and key.  A saved source keeps its app.  Add another source to use a different app.

## Keys

A key is a secret that lets Riosoma read the app on your behalf.  Use a key with read access to the objects you intend to sync.  The icon beside {{ui:sources.app.key}} opens {{ui:sources.app.createKey}} in a new tab at the app's own key page.

The list below comes from the same catalog as the form, so new apps bring their key pages with them.

| App | Connection | Guidance |
| --- | --- | --- |
{{app-keys}}

Once saved, the key stays in secret storage and its value never returns to the form.  {{ui:sources.app.keyReplace}} supplies a new key, and {{ui:sources.app.keyRemove}} removes the stored key.  An empty replacement keeps the existing key.  Save changes before testing a saved source, since that test uses its stored settings and key.

## Salesforce credentials

Enable the client credentials flow in your Salesforce external client app, grant the `api` scope, and select a Run As user with read access to the objects you want.  Copy its consumer key and client secret.  Use your instance's HTTPS address on `my.salesforce.com`, including the full Developer Edition host when applicable.

## Pipedrive records and custom fields

Sign in with a connected Pipedrive account, or use a personal API token from Pipedrive under Personal preferences, API.  Record visibility follows the account's or token owner's permissions and the company plan.  The connection test names inaccessible objects and their requirements, and the wizard offers the objects the sign-in can read.  Projects requires plan or add-on access, and the mailbox requires email sync.  Call logs are limited to those assigned to the token owner.

The source reads people, organizations, deals, leads, activities, products, pipelines, stages, labels, notes, users, file metadata, call logs, goals, projects, tasks, filters, and account configuration such as field definitions, activity types, roles, and permission sets.  Archived deals, leads, and projects are available as separate objects.  Product variations, deal line items, note comments, followers, and other related records are read through their parent lists.  Syncing related records can consume more of the company's daily API budget.

Custom fields appear under `custom_fields` with their Pipedrive display names.  Two fields with the same name get distinct columns using their field keys as suffixes.  Single- and multiple-choice values use the available option labels.  A value with a missing definition or deleted option retains its available API key or value.  A monetary custom field has a separate currency column.  Existing synced tables configured with field keys continue to read the original values.

## Zoom scopes

Create and activate a Server-to-Server OAuth app.  Copy its account ID, client ID, and client secret.  Grant `user:read:user:admin` for the key test, `user:read:list_users:admin` for Users and meeting discovery, `group:read:list_groups:admin` for Groups, and `meeting:read:list_meetings:admin` for each user's meetings.  The test reports missing scopes even when no objects are available.

## Zoho CRM refresh tokens

Make a Self Client in the [Zoho API Console](https://api-console.zoho.com/) with `ZohoCRM.modules.READ`, `ZohoCRM.settings.READ`, `ZohoCRM.users.READ`, and `ZohoCRM.org.READ`.  Follow Zoho's [Self Client instructions](https://www.zoho.com/crm/developer/docs/api/v8/auth-request.html#self-client) to exchange its code for a refresh token.  Enter the client ID, client secret, refresh token, and matching data center.  The United States data center is the default.

## Connecting through an account

Apps such as GitHub offer {{ui:sources.app.account}} instead of a key.  Choose your existing account, or use {{ui:sources.app.connectAccount}} to sign in at the provider.  After connecting, choose the account, test the source, and pick objects as usual.  Your password stays with the provider.  The source stores the connection ID, and the server keeps access credentials sealed separately.

Connecting shares the account's permitted app data with the source.  Everyone allowed to sync from that source uses the connecting person's account, including scheduled syncs.  A viewer's own connected account does not change whose data the source reads.  Riosoma only reads app data.

GitHub asks for `repo read:org`.  GitHub OAuth apps have no read-only scope for private repositories, so the authorization grants broader access than Riosoma uses.  Riosoma reads repositories, issues, and pull requests, and never writes to GitHub.  Repository issues include pull requests, identified by the `is_pull_request` column.  Labels, assignees, authors, and milestones appear as names.

An admin registers the provider's OAuth app under {{ui:settings.nav.integrations}}.  Register the exact callback address shown on that page, enter the client ID and client secret, and enable the provider.  For GitHub, create an OAuth app in GitHub's developer settings and use that callback address as its authorization callback URL.  Server operators can instead set `RIOSOMA_GITHUB_OAUTH_CLIENT_ID` and `RIOSOMA_GITHUB_OAUTH_CLIENT_SECRET`, and restart the server.  These server settings take precedence over credentials entered on the admin page.  An unavailable app explains where an admin can set it up.

Riosoma currently keeps one account per person and provider.  {{ui:sources.app.connectAnother}} replaces that account.  Connecting a different account stops sources using the previous account until you edit each source, choose the replacement account, and save it.  Reconnecting the same account keeps existing source references.  Disconnecting warns you and names sources that will stop syncing.  After disconnecting and connecting again, edit each source, choose the reconnected account, and save it.  If access is refused, cannot renew, or belongs to someone who no longer has active organization membership, the error names the person who connected the account and asks them to connect again under {{ui:settings.nav.connectedAccounts}}.

## Objects and syncing

The wizard shows the app's preset object names, plus objects it discovers, such as one object per form or custom objects.  Choose an object to preview records and select fields and record keys, then set the table's sync schedule.  Available objects depend on the app, its account, and the key's permissions.

App sources support scheduled copies.  They read records only.  Edits in Riosoma never write to the app, and an app source does not run custom queries or provide a live table.  Previewing and syncing can use the app's request allowance.  Deleted objects require choosing an available object again.

Intercom’s companies object includes at most 10,000 companies.  Larger workspaces need a separate export for the remaining companies.

Zendesk’s tickets object reads the incremental export and leaves out deleted tickets.  Custom ticket fields become columns named by their field IDs and labeled with their titles, and dropdown and multi-select values appear as their option names.  The source reads with the role of the person who created the OAuth client, and an object that role can’t read is left out and named with the role it needs.

## When a test fails

The test checks the address, connection, encryption, sign-in, object discovery, and a sample read.  Read the first failed step and its app-specific advice.  Later steps may be skipped until that failure is fixed.

For an address or encryption failure, check the app setting and ask the server operator to check connectivity and network rules.  For a sign-in failure, open the key page, check read permissions, and replace an expired or revoked key.  For discovery or read failures, check access to the object and whether it still exists.  If the app is limiting requests, wait before testing again.  {{ui:sources.test.details}} can help an operator diagnose the failure.

### Xero

Connect your Xero account, and choose an organization.  A single organization is selected automatically.  The source reads contacts, invoices, credit notes, payments, bank transactions, accounts, items, tax rates, tracking categories, quotes, purchase orders, and manual journals.  Accounts, items, tax rates, and tracking categories arrive as complete lists.  Other objects use pages of 100 records.

Xero requests `openid`, `profile`, `email`, `offline_access`, `accounting.invoices.read`, `accounting.payments.read`, `accounting.banktransactions.read`, `accounting.contacts.read`, `accounting.settings.read`, and `accounting.manualjournals.read`.  Riosoma only reads accounting data.  An admin can register the app under {{ui:settings.nav.integrations}}, or an operator can set `RIOSOMA_XERO_CLIENT_ID` and `RIOSOMA_XERO_CLIENT_SECRET`.

### QuickBooks Online

Connect your QuickBooks Online account, and select the company during consent.  Choose Production for a live company or Sandbox when using development credentials.  Production is the default.  The source reads customers, vendors, employees, items, accounts, invoices, bills, payments, bill payments, estimates, sales receipts, purchase orders, credit memos, journal entries, classes, departments, and tax codes.

QuickBooks Online requests `com.intuit.quickbooks.accounting`, `openid`, `profile`, and `email`.  Intuit's accounting scope allows writes, but Riosoma only sends GET queries to read accounting records.  A refused object is left out with an explanation, and a revoked connection asks you to connect again.  An admin can register the app under {{ui:settings.nav.integrations}}, or an operator can set `RIOSOMA_QUICKBOOKS_CLIENT_ID` and `RIOSOMA_QUICKBOOKS_CLIENT_SECRET`.

### Pipedrive

Connect your Pipedrive account, or keep using a personal API token.  A connected account reads the company's own API host, which Pipedrive names when connecting and can change on a refresh.  Riosoma keeps that host only when it is an `https` address on a real `pipedrive.com` subdomain with no port, path, query, or credentials.

Scopes are fixed on the app at Pipedrive rather than requested while connecting, so an admin grants the read scopes the objects need, such as `deals:read`, `contacts:read`, and `activities:read`.  Objects the scopes do not cover are reported as not allowed while the rest stay readable.  A revoked connection asks you to connect again.  An admin can register the app under {{ui:settings.nav.integrations}}, or an operator can set `RIOSOMA_PIPEDRIVE_CLIENT_ID` and `RIOSOMA_PIPEDRIVE_CLIENT_SECRET`.

### Analytics and advertising reports

Google Analytics 4 and Google Ads offer daily reports as synced tables.  Connect an account or supply the credentials, then choose a ready-made report when you add a synced table.  To define a custom report, load report fields in the source setup, choose dimensions and metrics, and add the report.  For ads, choose a level first.  The setup checks field combinations before adding the report.  The calendar date, the advertising level's identifiers, and any other dimensions form the row key.

The first sync reads the last 30 completed days in the property's or account's time zone by default.  You can set a window of 1 to 365 days.  Subsequent syncs resume from the last successful date with a three-day lookback within that window.  They update matching rows, preserve older days, and can remove rows that disappear within the dates refreshed.  Empty days produce no rows.  Whole-number metrics such as sessions and clicks become number fields.  A value too large to store exactly stops the sync instead of being rounded, and choosing a text field for that metric keeps every digit.  Google Ads amounts converted from micros are stored as exact decimal text, and can be changed to a number field when some rounding is acceptable.  The Google Ads account currency appears in a separate column.

- **Google Analytics 4.**  Enter the numeric property ID and supply a Google service account JSON key with Viewer access to the property, or connect your Google account.  The connected account requests `analytics.readonly`.  Enable the Google Analytics Data API in the Google Cloud project.  Ready-made reports cover sessions and users by channel, page views, events, and conversions.  The `(other)` bucket represents values Google grouped together, and appears when Google supplies a date for it.
- **Google Ads.**  Enable the Google Ads API in the OAuth client's Google Cloud project.  Connect a Google account with Ads access and list the accessible customer accounts.  You can also supply a legacy developer token.  For access through a manager, enter the manager ID to list its eligible customers.  Riosoma requests the `adwords` scope.  Ready-made reports cover campaigns, ad groups, and search terms.  [Google Ads API access](https://developers.google.com/google-ads/api/docs/api-policy/developer-token)

An administrator can configure the Google Analytics 4 and Google Ads OAuth clients under {{ui:settings.nav.integrations}}.  Register the callback address shown for each connection.  Both use Google's offline consent flow.
