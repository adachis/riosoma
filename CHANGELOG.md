# Changelog

## [Unreleased]

## [0.96.3] - 2027-01-02

Riosoma 0.96.3 is a security and bug-fix release.  It updates the library behind live updates (ws).  Two flaws in the old version let anyone signed in to your server slow it down or use up its memory.  If people you don't know can sign in to your server, update soon.  Rio now answers questions about dates, such as last quarter or this month, in your time zone.  This release also fixes an automation filter that could stop everyone from adding or editing records in a table.  You can update straight from 0.95.0 or any 0.96 release.  There aren't any new database migrations since 0.96.0.

### Security and dependencies

- The WebSocket library (ws) is now on 8.23.4.  In older versions, someone signed in to your server could send a message in tiny pieces to use up its memory (CVE-2026-162253) or keep it too busy to answer anyone else (CVE-2026-162251).  If people you don't know can sign in, update soon.  The update also fixes two flaws in compressed messages, which Riosoma doesn't use (CVE-2026-162250 and CVE-2026-162252).
- The Databricks driver is now on 3.2.0, which brings a newer version of its network library (Thrift).  With the old one, a malicious or compromised server could send a response that used up the connector service's time and memory (GHSA-8cj2-994r-9fpq).
- glob and minimatch are updated to clear seven lower-severity advisories.  Riosoma never passes them a pattern that someone else wrote.
- The libraries for Word exports, XML, page navigation, content types, and signing in to Amazon RDS databases are updated too.
- Running from source now needs Node 24.22.1 or later.  The Databricks driver asks for it, and earlier versions have a flaw in how Node reads Brotli-compressed data (CVE-2026-111497).  The container images already have it.

### Fixes

- Ask Rio about last quarter, this month, or any other period, and it now counts only those days, in your time zone, and tells you the dates it used.  It used to give totals for all time.
- Rio and scheduled routines no longer ignore a filter condition they got wrong.  They used to answer without it and not say so.  Now the condition is refused, and Rio corrects it.
- A scheduled routine works out dates such as today and last week in its own time zone.  It used to go by UTC.
- Rio reads a saved view's dates, such as due today, in your time zone, as the grid does.  It used to go by UTC.
- Dates land on the right day in a time zone written as an offset, such as +02:00, or as a short name, such as PST.  Filters, groups, charts, and formulas read an offset backwards, and gave a short name no daylight saving.
- A filter on a lookup of times uses the time zone the original field sets, as its groups and charts already did.
- A lookup, rollup, count, linked record name, or sparkline that depends on dates now shows them in your time zone, wherever it appears.  Outside UTC, a lookup of a formula or of today's records could show a different value from the original field.  Views, groups, dashboards, calendars, search, shared views, downloads, and a record opened or picked by itself all follow it, and two people in different time zones no longer share one saved order.
- A view filtered by today, on a date with a time zone of its own, changes at midnight there.  It could show the day before until midnight in the reader's time zone.
- A color rule on a lookup of times uses the time zone the original field sets, as filters do.
- Time zones with an older name, such as Asia/Calcutta, Europe/Kiev, and US/Pacific, work on every PostgreSQL.  Some systems' PostgreSQL doesn't know them, so a view, filter, or chart for a person in one of them failed.
- A formula that uses DATEADD sorts, filters, and groups in every time zone.  It used to do so only in UTC.
- A formula that moves a date before the year 1 or past the year 9999 is blank, and one that reads such a date out of text says it isn't a date.  Either could keep the whole view from loading.
- Adding a tiny fraction of an hour with DATEADD no longer keeps the view from loading.
- Changing a date field's time zone regroups and refilters the lookups that read it right away.
- A filter for empty lookups includes the ones that show an error, as color rules do.
- A filter on a lookup of places, amounts, date ranges, or signatures matches what the cell shows.  A filter for USD 100 found nothing, and one for a word such as label found every place.
- Filtering or sorting by a formula that holds a list now works whenever PostgreSQL can compute the formula.  It used to keep the view from loading.
- A date at the very end of the year 9999 no longer stops a calendar feed.
- An automation that starts when a record matches a filter can no longer block changes to its table.  If the filter used a formula Riosoma can't filter by, nobody could add or edit a record.  Riosoma now refuses the filter when you turn the automation on or publish it, and ignores one that stops working later.
- A link field limited to a view offers nothing, instead of blocking edits to the record, when that view's filter stops working.
- Search finds the dates that a rollup shows.
- Very small and very large amounts are written out in full, such as USD 0.0000001, when you copy, export, or filter by them.
- Totals, charts, and dashboard tiles refresh when a formula in them reads another table and that table changes.
- When you read a long list through the API a page at a time, a linked record's name that depends on today's date keeps the day the list began, like the rest of the record.
- A routine now hears why a filter or a date was refused, so it can fix the question.
- When Rio asks you a question, it waits for your answer before it changes anything.  It could make a small change in the same turn as the question.
- Rio no longer repeats a question it has already asked with buttons.
- Apps connected through MCP can ask for a period or a range of dates when they find, count, or total records.
- Reading a large spreadsheet for ingest takes about a third less time.
- Ingest can read much wider sheets.  A file format that reads 1,000 rows at a time used to fail on a sheet with around 200 columns.
- An automation or script that keeps a lot of data in memory now finishes normally.  If it used more than about 10 MB after looking up records or waiting, Riosoma used to say something went wrong on the server, even though the script had done its work.
- When a script, automation, or file format runs out of memory, Riosoma now always says so.  It used to give a script error with no details, or say something went wrong on the server.
- When a script step runs past its time limit in the middle of one long operation, the run now keeps the output the script had already set.

## [0.96.2] - 2026-12-26

Riosoma 0.96.2 is a bug-fix release.  When the database is busy or its connection drops, Riosoma now tells you what happened, whether some of your change may have been saved, and whether it's safe to try again.  The server keeps running if the database goes away during an organization export or import, a sync out, or a file format build.  Also, the record side panel isn't see-through anymore in the Nature, Kawaii, and PSOne themes.  You can update straight from 0.95.0 or any 0.96 release.  There aren't any new database migrations since 0.96.0.

### Dependencies

- The MCP SDK is updated.  So are the libraries for email, the text editor, maps, document exports, Markdown, HTML cleaning (DOMPurify), and signing in to Amazon RDS databases.

### Fixes

- When you open a record in the side panel, it now has a solid background everywhere.  On a phone, the page used to show through the panel in the Nature, Kawaii, and PSOne themes.  On a dashboard, the tiles in those themes used to show through the panel at any screen size.
- When you open a panel with a button, the button's tooltip no longer covers it.  Opening Rio used to leave the "AI: Ask Rio" and "Close Rio" tooltips on top of the list of past conversations.
- When the database is too busy to respond in time, Riosoma now says the server is busy and to try again in a moment.  It used to say something went wrong on the server.  The app, the public APIs, AI assistants connected over MCP, connected apps signing in with OAuth, and SCIM directories all get the new answer.
- If a change fails partway through because the database is busy or its connection drops, Riosoma now tells you that some of it may have been saved, and to check before trying again.  This applies to people using the app or a public form, AI assistants, scripts, automations, and programs using the public APIs.  Before, they got an answer that invited them to try again, which could save the same change twice.
- If a change hits a bug in Riosoma, you'll now get a message saying something went wrong on the server.  It used to say the server was busy, even though trying again couldn't fix the problem.
- If a file import hits a bug in Riosoma, the file now shows that it failed, and the server log says why.  Before, the file kept showing that it would try again later.
- The server log now says what broke when a script or automation hits a bug in Riosoma, even if the script catches the error.
- The whole server used to stop if the database went away during an organization export or import.  Now the server keeps running, and the export or import is marked as interrupted once the database is back.
- The whole server also used to stop if the database went away right as a sync out started, or while Riosoma was building a file format for ingest.  Now the server keeps running, and the sync out starts again once the database is back.  If a file format build gets cut off, you can cancel it and start it again.
- When Riosoma's own database is busy, connected tools, live tables, sync out previews, synced tables, and connected apps no longer blame the outside service.  They used to say that service was unavailable, or ask you to reconnect an account that was fine.
- Riosoma now tells you if the database is busy during an organization archive upload, import, or export.  Before, it could say the archive was damaged or that something was wrong with the file.  The server log now says what broke, too.
- If a connected tool switches to a different authorization server, Riosoma now asks an AI admin to authorize the connection again.  It used to say the tool was unavailable, which didn't tell anyone what to do.
- The script panel now says so when a script stops because something went wrong on the server.  Before, it just said the connection had closed.
- In the JavaScript SDK, an error's `retryable` is now `false` for a `500` response, since the change may have been saved.
- One busy tile no longer keeps the whole dashboard from loading.  That tile says the server is busy, and the other tiles show their data.
- Browsers now keep the fonts and theme files of a site on its own domain, so its pages load faster on a second visit.  Those files used to get downloaded again for every page.
- On a published site, the filters at the top of a page now have space below them.  The **Apply filters** button used to touch whatever came next.
- A public demo's health check now reports the connector service's real state.  It used to say the service was unavailable even when it was running.

## [0.96.1] - 2026-12-25

Riosoma 0.96.1 is a security and maintenance release.  It updates the web server (Fastify), the SQL Server driver (tedious), and the HTTP client library (axios) because all three had high-severity vulnerabilities.  It also updates other dependencies and fixes a bug where a busy server could refuse small files.  You can update straight from 0.95.0 or any 0.96.0 release, and there aren't any new database migrations since 0.96.0.

### Security and dependencies

- Fastify is now on 5.12.10.  Older versions had an issue (CVE-2026-135218) where anyone who could reach your server could send a request in tiny pieces and use up its memory until it crashed, without signing in.  If your server is reachable from the internet, update soon.  The update also fixes a flaw that could let a request past a sign-in check (CVE-2026-133326).  Riosoma's own sign-in checks aren't written in the way that flaw needs.
- The SQL Server driver (tedious) is now on 20.6.0.  In older versions, a malicious or compromised SQL Server could send a bad packet size and lock up the connector service talking to it (CVE-2026-150442).  If you're connecting to SQL Server databases you don't control, update soon.
- axios is now on 1.22.0, which fixes a crash that another vulnerability could trigger in requests that can be canceled (CVE-2026-139876).
- semver, minimatch, and hono are updated to address lower-severity advisories (CVE-2026-137201 in semver and CVE-2026-154431 in hono).  Riosoma doesn't use the affected part of hono.
- nodemailer is now on 10.6.10, which fixes several ways an unusual address could send an email to the wrong domain.  Riosoma already refused those addresses.
- The MySQL, MongoDB, Firebird, SQL Server, Snowflake, ClickHouse, and BigQuery drivers are updated, along with the map, text editor, and document export libraries.

### Fixes

- A busy server is much less likely to say that a small file is too large.  Riosoma gives itself a few seconds to read each file, and that time used to include starting the program that reads it.  So when the server got overloaded, a small document in a knowledge library could fail permanently, and checking or importing a PDF could fail too.  The time now starts when the reading does, and if a library document's reader can't start, Riosoma tries the document again.  If you had a small document fail with a message about limits, upload it again.

## [0.96.0] - 2026-12-13

Riosoma 0.96.0 has everything from 0.96.0-rc.1 and 0.96.0-rc.2 (listed below).  It also includes the fixes that came out of re-certifying every connector against live services.  Databricks and Airtable sources are also certified for the first time.  You can update straight from 0.95.0, 0.96.0-rc.1, or 0.96.0-rc.2.  If you're coming from 0.95.0, the app will run the database changes on startup (migrations 0151 to 0157).  There are no new migrations since the release candidates.

### Connector certification

- Every source connector was re-certified on 0.96.0 against live services and the local test fleet, so each certificate in [packages/connectors/certifications](packages/connectors/certifications/) now lists this version.
- Databricks and Airtable sources have their own certificates now.  The Databricks source was tested against a SQL warehouse on Unity Catalog.  The Airtable source was tested against a real Airtable base.  The Teradata source's certificate will come in a later release because Teradata's test service was down for maintenance during certification.  The Teradata fixes below were tested against a real Teradata system before the outage.

### Fixes

- Teradata sources couldn't connect to any server because the connection sent the port as both the database port and the TLS port, so the driver rejected it.  Now a TLS connection just uses its port as the TLS port, and a plain connection uses it as the database port.  If you don't set a port, it defaults to 443 with TLS and 1025 without it, and toggling TLS on the form switches the port between those defaults.
- Listing tables on a Teradata system was failing because one of the catalog queries used a reserved word for a column name.  Every name in those queries is quoted now.
- Saved Teradata queries that ended with a sort were failing to preview or sync because Teradata doesn't allow sorting inside a subquery.  A sort by a selected column, alias, or position now moves to the outer query.  Other sorts keep their order.  If the sort can't be kept safely, the source just asks you to sort by a selected column instead of throwing a syntax error.
- Testing an Airtable connection, previewing, or listing tables now stops at the first network error and tells you Airtable can't be reached.  Before, it kept retrying for about 30 seconds and then said Airtable took too long to answer.  Syncs still retry as before.
- Help text under a setting (like the hint under "Files from outside the organization") no longer looks double-spaced in themes with tall body lines, and it has a gap above and below it.  The settings on the files page no longer sit right against each other while they load.
- The "Virus scanning" heading on the files settings page now has the same spacing above it as all the other sections.
- The time zone field no longer snaps back to the old time zone, and the suggestions don't close when you start typing right after opening a form.  You might've run into this when setting up a scheduled report on a phone.  The browser scrolled the form to show the field as you typed.  The scrolling caused the time zone to snap back and the suggestions to close.

### Security and dependencies

- Both images are now on the current distroless Node.js base image, which includes the fix for a high-severity glibc vulnerability (CVE-2026-136270).

## [0.96.0-rc.2] - 2026-12-07

Riosoma 0.96.0-rc.2 is the second release candidate for 0.96.0.  It moves Zendesk sources over to OAuth sign-in, fixes missing corners and shadows across the themes, and fixes issues that came up during live tests against Google Cloud Storage and Airtable.  You can update straight from 0.95.0 or 0.96.0-rc.1, and there aren't any new database migrations in this release.

### Upgrading

- Zendesk sources now sign in with a Confidential OAuth client (using its client ID and secret) instead of an agent's email and API token.  Zendesk is retiring Support API tokens.  Accounts created on or after July 28, 2026 can't use them, no account can create new ones after October 27, 2026, and all of them stop working on April 30, 2027.  A Zendesk source saved with an API token stops syncing after this update and asks you to reconnect.  You just need to edit the source, create a Confidential OAuth client in Zendesk's Admin Center, and put in its client ID and secret.  The source keeps your subdomain and clears out the old token when you save.

### Fixes

- Some corners, shadows, and borders were pointing at style tokens that none of the themes actually define.  Those corners, shadows, and borders now use style tokens the themes define.  Inline code, grid choice pills and checkboxes, row header actions, automation port buttons, Airtable report formulas, and the governance settings were showing up with square corners in every theme.  The database prompt button had no shadow, and the demo banner had no bottom border.  Also, banners, the calendar, tooltips, and drag previews now use the theme's card, popover, or toast corners, so a two-line banner or tooltip won't turn into a stadium in themes that have pill-shaped controls.
- The Discard and Save buttons now have room above and below them.  At the bottom of a settings page, they used to sit a pixel or two from both the bar's top border and the screen's bottom edge.
- If a Google Cloud Storage attachment no longer exists, it's now treated as missing rather than as a storage failure, so copying an archive with a missing attachment can continue.
- Airtable connection tests and requests now properly stop when they hit their timeout, even if the network stalls during the address lookup.
- A script that sleeps past its time limit will now always end with the time limit error.  Before, it could finish without throwing the error if the server was busy.

### Security and dependencies

- terser has been removed from the dependency tree.  It was an optional peer of the build tool that wasn't being used anyway, and versions through 5.51.2 leak source in their source maps (GHSA-6jpm-p5cq-9q44).

## [0.96.0-rc.1] - 2026-12-05

Riosoma 0.96.0-rc.1 is the release candidate for 0.96.0.  It adds new data sources and sign-in options, rebuilds every theme on the aggregate design system, and fixes layout, spacing, and sync problems found across the themes and browsers.  You can update straight from 0.95.0, and the app will run the database changes on startup (migrations 0151 to 0157).

### Upgrading

- Five themes are retired: `colorful-minimalist` moves to `london`, `kicks` to `brutalist-neo`, `maximalist-lite` to `maximalist`, `pixel-art-game` to `retro-game-manual`, and `shabby-chic` to `victorian`.  Anywhere a theme choice is saved, it'll move to the replacement, and old links, exports, and archives will resolve to the replacement too.  When a choice moves, it picks up the replacement's default scheme and mode.  Riosoma now ships with 47 themes.
- Two theme IDs are renamed: `industrial-retrofuturism` is now `industrial`, and `retro-neo-future` is now `retro-neon-future`.  Migration 0156 updates any saved choices and keeps the palette you were using if the theme's new default scheme is different from the old one.
- MySQL sources have a new Allow public key retrieval setting under Advanced, which is off by default.  The updated MySQL driver (mysql2 3.26.0) refuses to fetch the server's public key over a connection without TLS unless you opt in, which means a MySQL 8.4 or 9 source with TLS turned off can fail to sign in after the server restarts.  You'll need to either turn this setting on or use TLS.  The setting only shows up when Secure connection is set to Off or Use if available, and testing the source will point you to the fix if the fetch gets refused.
- The database migrations (0151 to 0157) run automatically on startup.  They cover the theme retirements and renames (0151 and 0156), the GitHub and Apple sign-in providers (0152 and 0154), the Access and FileMaker import platforms (0153), Google Cloud Storage (0155), and the Smartsheet sync markers (0157).

### Themes and appearance

- All 47 themes are rebuilt on the aggregate design system, so each theme actually has its own typography, shapes, borders, and card styles now instead of just putting a different color palette over one shared style.  Color scheme cards render in their own scheme's colors, view tabs grow to fit their names, and the automations section stays inside the sidebar.
- Expandable panels (like the connection options on a source form) now match the rounding of the card's corners instead of using the control's pill corners, so a tall panel won't cut through its own content anymore.  The trigger also matches the panel's corners in every theme.
- The Appearance page holds its layout while themes load.  The preview sits in a reserved frame instead of pushing the scheme cards down when it finishes loading, and organization theme checkboxes keep their labels on a single line.
- If you undo a theme change that was saved before the rebuild, or replay one from the offline outbox, it restores the actual palette you picked instead of falling back to the theme's new default.

### Data sources

- Google Analytics 4 and Google Ads are report sources.  When you pick a report (dimensions, metrics, and a rolling date window with a lookback), it syncs into a table keyed by its dimensions so resyncing updates existing rows instead of creating duplicates.  GA4 connects with a service account or Google sign-in, and Google Ads uses a developer token and Google sign-in.  Saved secrets stay tied to the account they were saved with, reconnect prompts tell you who originally connected the account, and Google Ads micros are expanded to exact decimal values.
- Pipedrive is now a full app source, covering people, organizations, deals, leads, activities, products, pipelines, stages, notes, and more, with related records pulled through their parent records.  You can connect with OAuth (an administrator registers the app under Settings, Integrations, or with `RIOSOMA_PIPEDRIVE_CLIENT_ID` and `RIOSOMA_PIPEDRIVE_CLIENT_SECRET`) or with an API token.  If an account's plan doesn't include certain objects, they're just treated as unavailable instead of failing the entire source.
- Zendesk Support is an app source.  Tickets sync using the incremental export (leaving out deleted tickets) along with users, organizations, groups, ticket fields and forms, brands, macros, views, satisfaction ratings, and ticket metrics.  Custom ticket fields turn into columns named after their titles, and dropdown values show up as option names.  You connect with your subdomain, agent email, and an API token, and requests are automatically paced to stay within the export limit of ten per minute.
- There's a new OneDrive and SharePoint file picker that lets you browse and search your own OneDrive and any SharePoint sites you have access to, so you can pull files into Riosoma through your Microsoft connection.  Listing and importing files always uses your own connection.

### Sync out and storage

- Smartsheet is a sync out destination alongside Airtable.  You can sync a table or view to a sheet in a workspace or folder, and column types map over to Smartsheet's types.  Riosoma never deletes Smartsheet data it can't prove it owns, so if you have removal turned on, obsolete synced rows are reported for an editor to remove and the sync recovers once they're gone.  If a sheet is full, it reports that it needs cleanup and resumes on the next run.  Any numbers outside Smartsheet's range are sent as exact decimal text.
- Google Cloud Storage joins S3 and Azure Blob Storage for attachment file storage, configured using the five `RIOSOMA_FILES_GCS_*` settings.  Larger files upload using resumable sessions so they can pick back up if a connection drops, and downloads can redirect to signed URLs.

### Sign-in and accounts

- Sign in with Apple joins the sign-in providers, and the setup steps are in the sign-in and single sign-on settings.  Identities are scoped to the organization and the verified Apple team, which means the same Apple account can sign in to two different organizations on one instance, and private relay addresses work too.  If a provider gets disabled or reconfigured in the middle of someone signing in, it won't let the session open.
- GitHub is also a sign-in provider now, using the same account-linking and invitation rules as the others, with setup steps in sign-in settings.  GitHub rate limits show up as temporarily unavailable instead of a bad sign-in.

### Migrations from other apps

- One-time migrations from Microsoft Access and FileMaker are here.  Access `.accdb` and `.mdb` files import with relationships turned into linked records and attachments imported as files.  System and linked tables are skipped (and listed in the summary), and encrypted files fail with a clear message.  FileMaker imports take FMPXMLRESULT exports (one per table, optionally paired with the Database Design Report to get relationships and value lists), and you can import multiple table exports together as a single base.  Imports are capped at 250,000 records, and any damaged or oversized values get counted instead of failing the whole import.
- Asana projects on the free plan now import without custom field columns, and the import report includes a note, rather than failing before reading a single task.

### Assistant

- Rio's tool features, along with file ingest builds and studies, are working again on the built-in chat provider's power tier, where every tool request was previously failing.  The provider doesn't retain anything from these requests, and if a stream ends without a final event, it fails cleanly instead of running an unconfirmed tool call.
- When the built-in chat provider refuses a request, Rio now shows the refusal message as its reply instead of giving you a blank answer.

### Fixes

- On phones, selects and comboboxes now match the height of text fields, and the buttons inside fields (password reveal, chevrons, and number steppers) fit inside the border in every theme, even the ones with thick borders.
- If a select's chosen value doesn't fit on one line, the selected value wraps instead of getting cut off with an ellipsis, so you can read long options in full on narrow screens.  Small selects still keep the ellipsis.
- Select fields whose options have formatted labels now show only the label when they're closed.  That keeps them one line tall instead of growing to two lines once their values load.
- If you move to another action and then press the original toolbar action again, its tooltip no longer pops back up and gets stuck on screen.  Also, select controls measure their wrapped values after the browser finishes resizing.  That stops Safari from reporting a resize loop on screens with a select.
- The group buttons above pickers don't get sliced in half at phone widths anymore.  The strip cuts off at a whole row and scrolls to show the remaining rows, with an 8px gap between buttons and between wrapped rows.
- Phone layouts have a bit more room to breathe now.  Settings shows one section at a time with an All settings back button.  Page titles wrap to two lines before truncating, and the search placeholder fits in every theme.  Rio's history is now a clock button with the conversations in its menu, and labels sit 8px above their controls.
- A bunch of spacing issues are fixed across the app.  Forms keep a gap above the submit button and line up link questions with everything else, and the Sort count pill shows its padding.  Home's phone toolbar uses icons for Trash and the two imports.  Database cards fit longer names, and the database title on phones stays inside its button.
- Dashboard actions fit inside their toolbar in every theme now, and the toolbar remeasures itself when a theme or font switch changes the button sizes, so labels don't hang past the edge in WebKit anymore.
- In forced colors mode, every button uses the system button text color, field errors and logo previews use system colors, and active toolbar buttons and link picker labels stay readable across every browser and theme.
- Pages hold steady after the theme rebuild: the loading logo and record menus keep their reserved space, record panel link buttons stay on one line, and link choices don't overlap anymore.  Text-only dialogs keep keyboard scrolling working in short windows, and theme previews load in WebKit.
- In WebKit, clicking Add a step below a tall trigger in the automation canvas now opens the step menu instead of picking the wrong step.
- Switching the account on a Google Analytics 4 or Google Ads report clears out the old account's fields and choices from the panel instead of leaving them behind, and Google Ads reports under different managers no longer share a single saved identity.
- Pipedrive child lists now show their known columns even if the sample comes back empty.  Built-in columns also show up before custom fields (with a note when custom columns are left out), and option labels with commas in them stay together as one choice.
- OneDrive and SharePoint now report throttling and malformed responses as upstream errors instead of waiting past the request deadline or showing an empty folder.
- The startup shell and theme files are served precompressed now, so a cold load downloads a lot less data (the release shell drops from 780,508 bytes down to 246,297 bytes).

### Security and dependencies

- The container image now uses OpenSSL 3.5.10 from Debian security, layered over the distroless base until that base catches up, so the image vulnerability scan is clean again.
- Five dependency advisories are cleared by updating glob (GHSA-qxr8-q827-836c), cross-spawn (GHSA-ghv9-86vm-4v8m), ws (GHSA-37g9-w4hg-h9qr), and minimatch (GHSA-cf2h-pxjq-68xw and GHSA-c859-jr93-m5j4).
- Routine runtime dependency updates include MapLibre, DOMPurify, Marked, sharp, docx, Tiptap, mssql, and nodemailer.  Nodemailer now reports an error if a message option can't be converted to text instead of killing the process.

## [0.95.0] - 2026-11-27

Riosoma 0.95.0 is the first public release, and it's a feature-complete preview before 1.0.  It includes everything from 0.95.0-rc.1 (listed below), plus the fixes from running the release candidate against live services and going through each install guide.  This release is English only.  Translation catalogs exist, but the translations aren't finished yet.

- Run the web app and API in one container on AMD64 or ARM64.
- You can install it using Docker Compose, the Helm chart, or the install guides for AWS, Azure, and Google Cloud, with a connector service that runs the driver-based sources.
- Pick a theme, and the app falls back to system fonts when the optional assets aren't there.
- You get signed update notices, and you can use the optional Compose updater to back up and update an install.
- Update straight from 0.95.0-rc.1, since it doesn't need any database changes.

### Connector certification

- The source connectors are certified against live services and a local test fleet, and each one has a dated certificate in [packages/connectors/certifications](packages/connectors/certifications/) showing the checks it passed.

### Data Source

- SFTP reads won't crash the server anymore if a connection closes while a read is still open.  FTP data connections also close before their control connection.
- Sorted results actually stay in order on Trino, Druid, ClickHouse, InfluxDB 3, and Redshift when a query sorts inside a subquery.
- You get a clear error message now instead of an HTTP error when a sort asks for a column that Elasticsearch or Typesense can't sort on (like `_id`, `_index`, or a Typesense field that isn't marked as sortable).
- Firebird sign-in timeouts report as timeouts.
- Athena sources using the default `AwsDataCatalog` work, whereas before they failed on every account.
- DynamoDB row keys now match each row's actual key values and keep very large numbers exact.  This changes the row keys for any DynamoDB syncs made with 0.95.0-rc.1.
- Cosmos DB was refusing sorted reads across partitions, so those now run on each partition key range and get merged together.  Filters and sorts on Cosmos DB system properties are also refused now.
- You can now preview and sync Fabric warehouses and read from them live.  Before, Riosoma connected to the warehouses and listed their tables, but every read failed.  Fabric refuses to run the query Riosoma used to get information about a table's columns.
- NoSQL connector errors now include the HTTP status and the service's error code, but never the response body.
- If Salesforce and Zoho CRM requests stall during setup, they'll retry within the operation's deadline instead of just failing the whole preview or read.

### File ingest

- The file reader was counting touched memory twice, so some workbooks were rejected with a memory limit error.  That's fixed, and each file reader gets 128 MB now.

### Notifications

- Go to Settings, Notifications, and use the Sign in with Microsoft button to connect Teams direct messages instead of pasting a refresh token.  An Integrations administrator sets up the Microsoft app once, either in Settings, Integrations, or using the new `RIOSOMA_MICROSOFT_TEAMS_*` settings.  Then they sign in with the account the messages should come from.  The page shows the sender's account.

### Interface

- Sortable lists will cancel a touch drag if you release it outside the panel, even if the preview hasn't caught up yet.
- The web clipper uses a version format every browser accepts, so release candidates load in Chrome.

### Install guides

- For Azure Container Apps, the guide creates and links a private DNS zone before setting up the database.  It also uses point-in-time restore for rollbacks because burstable servers refuse on-demand backups.
- For Google Cloud Run, the guide now puts startup and liveness probes on `/readyz` and `/healthz` (which Cloud Run's front end reserves), and it adds `--port=8080` to the upgrade deploy command.
- For AWS ECS on Fargate, the guide now creates the ECS service-linked role before the cluster on new accounts, and it uses a dated snapshot name for upgrades.

### Development

- Browser, connector contract, and CI runs are all steadier now across Chromium, Firefox, and WebKit.

## [0.95.0-rc.1] - 2026-11-20

This release candidate for 0.95.0 checks the install guides on each cloud before the release.  The first public build of Riosoma is a feature-complete preview before 1.0.  This release is English only.  Translation catalogs exist, but translations are incomplete.

- Run the web app and API from one container on AMD64 or ARM64.
- Install with Docker Compose, the Helm chart, or the AWS, Azure, and Google Cloud install guides, with a connector service that runs the driver-based sources.
- Choose a theme, with system fonts available when optional assets are absent.
- Receive signed update notices, and use the optional Compose updater to back up and update an install.

### Tables and views

- Spreadsheet-like tables on PostgreSQL with typed fields, attachments, linked records, lookups, rollups, formulas, and reusable named functions
- Grid, list, Kanban, gallery, calendar, timeline, Gantt, map, chart, pivot, and organization chart views
- Filtering, sorting, grouping, conditional colors, validation, and record locks, with sort directions labeled by value type and a field picker that opens first
- Imports, record downloads, comments, change history, undo and redo with confirmation for database and table creation, database copies, and snapshots that start immediately with progress and retry controls
- Find links suggestions for two-letter code fields such as countries and states
- A home screen with named folder rows, fast scrolling through long lists, labeled ways to start a new database or import a CSV or Excel file, and standard dragging across lists and designers

### Data Source

- Connections to SQL databases, warehouses, document databases, spreadsheets, files, APIs, and feeds, with a driver catalog for sources that need separately installed drivers
- App sources chosen by name in the source picker, with guided setup, a link to where each key is made, connection tests, object selection, and clear naming of any missing permission: HubSpot, Pipedrive, Jira, Confluence, Jotform, Calendly, Linear, Trello, Intercom, Shopify, Salesforce, Zoom, Zoho CRM, GitLab, Okta, Freshdesk, Mailchimp, Coda, Typeform, Xero, QuickBooks Online, and GitHub
- Sign-in for app sources through keys, OAuth, or a person's connected account, with tokens renewed for each run and never stored on the source
- Synced tables and live reads for supported connectors, Currency and Percent types for numeric warehouse columns, and clearer connection checks, sync explanations, and field selection guidance
- Inner, left, and full joined tables, local overrides, source-value history, and sync history
- Suggested column combinations in joined tables with editable names, source precedence, and split or widened outputs through REST and MCP
- Sync out to an Airtable table, with a schedule, live progress, run history, Sync now, field-to-column previews, change-only updates, sealed tokens, and an organization policy switch
- Source and joined data that follow table, field, and record access rules
- Connection forms inside the Add a table menu for people who manage sources, masked multi-line secrets that are never shown again after saving, and Snowflake key-pair sign-in help

### File ingest

- Automatic ingestion of incoming files into tables, with ordered processing, visible holds, resumable writes, private notifications, and files held while their formats are failing
- Reading of modern and legacy Excel workbooks, PDF page text, email and Outlook messages, images, and archives, with cell positions preserved, blank cells kept distinct from zero, identifiers kept as text, and explicit reports of reader limits, passwords, and unsupported formats
- Setup that studies unfamiliar files before ingestion, learns formats on probation, and activates only after a person approves, with readiness checks and audited commands
- Reading rules built from examples with blind tests, bounded spending, declarative layouts, signature matching, and questions for unresolved values
- Typed questions with scoped rules and audited answers, review flags, drafts with corrections and spot checks, hand edits preserved across retries, and reversible row removal
- Live upload, activity, question, rule, format, and summary screens with table access checks and realtime updates
- Controlled downloads, retention settings, and configurable probation for original files, with audited cleanup
- Shared file checks for uploads and imports, with scripts and Office macros from outside held, bounded PDF inspection, older TAR archive inspection, and audited outside-file policies

### Workflows and interfaces

- Forms, dashboards, and interfaces with pages and configurable blocks
- Pivot dashboard tiles with row and column groups, summaries, totals, and record drill-down, shareable dashboard filters and date ranges, and chart or pivot views carried into new tiles
- Automations with record, schedule, webhook, and button triggers, draft testing, publishing, and run history
- Manual automation wiring with rewiring, removal, undo, shared drafts, branches and merges, upstream record and token choices, complete simulation playback, and connections exposed through the API and automation tools
- A Send a notification step with recipient choices, inserted values, optional links, delivery that follows each person's preferences, and rendered messages in tests, simulations, and run history
- Automation script steps on their own threads, with per-script time limits, a five-minute budget per run, concurrency caps, and queued published runs
- Scheduled reports with PDF and Office document output
- Published sites with responsive navigation, hero headings, formatted text, images, video, card grids, SVG charts, folding lists, footers, and draft previews
- Site design options including themed bands, record accordions, alternating record sections, muted looping videos, image enlargement, a header button, custom navigation labels, hidden pages, Markdown footer links, and 1 to 100 records per page in each records block
- Gentle reveal, enlargement, and page-fade motion on published sites that owners can turn off, with visitors' reduced-motion preferences taking priority
- Verified custom domains for published sites and forms, HTTPS security headers, and public forms with currency and line items, conditional questions, confirmations, and preserved invalid drafts
- REST API, JavaScript SDK, command-line access, OAuth applications, webhooks, MCP tools with per-token rate limits and admin controls, and Riosoma apps for Zapier and Make

### Rio and AI fields

- Rio conversations that can read permitted data and propose databases, tables, views, dashboards, interfaces, and automation drafts
- Whole-table totals, averages, and rankings under the same record rules, hidden fields, and classification as every other read
- Change previews, approvals, receipts linked to each created table, view, dashboard, and interface, and undo for supported changes
- Automatic dashboard tile layout and plain-language explanations when a plan does not fit
- Configurable providers, AI fields, knowledge libraries, memories, and routines
- Permission checks, data-classification restrictions, usage tracking with this month's AI spending shown in Rio's panel, ingest spending settings, and environmental impact estimates where available
- An AI button in the top bar, conversations and drafts preserved through navigation and reload, and usable phone layouts

### Sharing and administration

- Database roles, field and record permissions, public view links, and organization units
- Sharing of databases and folders with new people under organization policies, invitations with clear restrictions, copied invitation links limited to items the sharer manages, and stronger access preserved when invitations are accepted
- Public view links and webhooks that read with the sharer's access across linked databases, protection of other people's links and embed settings, and password attempt limits counted per network address
- Password and passkey sign-in, two-step sign-in, emailed links, password recovery, administrator reset links, session controls, OIDC and SAML single sign-on, and SCIM provisioning
- Personal profile editing, People controls for roles, account status, and ownership, and a personal menu for settings, appearance, shortcuts, help, and sign out on every screen
- Contextual help for screens and controls, with a movable, resizable documentation window with search, history, and deep links
- Public demo mode with automatic read-only sessions, blocked changes and external requests, shared databases shown to visitors, and calm feedback on edit attempts
- Audit history with improved filters and deep links, retention controls, credential storage bound to the addresses keys were saved for, and configurable attachment storage and virus scanning
- Server setup, install guides, backups, upgrades, configurable update checks, and usage counts that begin disabled
- Riosoma branding throughout the app, organization logos, and theme changes that apply immediately and can be undone

### Security hardening

- Trusted Types enforced in the content security policy, HTTPS security headers on published pages, and a written security walkthrough
- Outside-tool PostgreSQL logins off unless `RIOSOMA_SQL_OUTSIDE_LOGINS=on`, with documented visibility, restricted capabilities, capped temporary files, and connections ended whenever a login is turned off, rotated, tightened, or loses its person or database
- Automations, single-step tests, and webhooks that act only with the access of the person responsible for them, re-checked on reruns, button runs, and resumed runs
- Provider, gateway, and paid search keys sent only to the addresses they were saved for, MongoDB connection strings refused when their options reach past the named servers, and unspecified IPv6 addresses treated as private for outbound requests
- Owner-only password reset links for administrators, owner-only single sign-on provider changes, and read-only provider settings for security admins
- Attachment rules that limit uploads to files a person could already open, hold unscanned pictures out of Word and PowerPoint exports, and preview attachments only as the type their signature names
- Fixed lifetimes for invitations and other expiring links across daylight-saving changes, and refusal of copied invitation links as a way into existing accounts

### Repository and release information

- [Getting started and feature overview](README.md)
- [Nice People License 1.0](LICENSE), with the [EcoLogits port](packages/ecologits/LICENSE) remaining under MPL-2.0
- [Contribution guide](CONTRIBUTING.md), [security policy](SECURITY.md), and generated [third-party notices](THIRD_PARTY_NOTICES.md)

The [install guides](docs/install/README.md) cover deployment.  The [help topics](docs/modules/) explain individual features and their configuration requirements.
