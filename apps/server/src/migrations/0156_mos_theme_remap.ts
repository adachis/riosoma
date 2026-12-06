import {
  LEGACY_SCHEME_MODE_REMAP,
  LEGACY_SCHEME_REMAP,
  LEGACY_THEME_DEFAULTS,
  MOS_THEME_DEFAULTS,
  THEME_RENAMES,
} from './mos-theme-remap-0156.generated.js';
import type { Migration } from '@riosoma/db';

const sqlLiteral = (value: string) => `'${value.replaceAll("'", "''")}'`;

const RENAMED_LIST = `(${Object.keys(THEME_RENAMES).sort().map(sqlLiteral).join(', ')})`;

const renameCases = Object.entries(THEME_RENAMES)
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([oldId, newId]) => `WHEN ${sqlLiteral(oldId)} THEN ${sqlLiteral(newId)}`)
  .join('\n      ');

const legacyDefaultCases = Object.entries(LEGACY_THEME_DEFAULTS)
  .map(([theme, scheme]) => `WHEN ${sqlLiteral(theme)} THEN ${sqlLiteral(scheme)}`)
  .join('\n      ');

const renamedDefaultCases = [...new Set(Object.values(THEME_RENAMES))]
  .map((theme) => `WHEN ${sqlLiteral(theme)} THEN ${sqlLiteral(MOS_THEME_DEFAULTS[theme]!.default)}`)
  .join('\n      ');

// A choice saved with no scheme showed the theme's legacy default palette before the upgrade.
// Where the mOS catalog defaults to a different palette, pin the scheme that keeps the old one.
// A legacy default whose scheme name changed resolves through the scheme remap first, so a
// renamed palette that matches the new default needs no pin.
const themeOnlySchemeCases = Object.entries(LEGACY_THEME_DEFAULTS)
  .map(([theme, legacyScheme]) => {
    const scheme = LEGACY_SCHEME_REMAP[theme]?.[legacyScheme] ?? legacyScheme;
    return scheme === MOS_THEME_DEFAULTS[theme]?.default ? null : ([theme, scheme] as const);
  })
  .filter((entry): entry is readonly [string, string] => entry !== null)
  .map(([theme, scheme]) => `WHEN ${sqlLiteral(theme)} THEN ${sqlLiteral(scheme)}`)
  .join('\n      ');

const tupleCases = (entries: Readonly<Record<string, Readonly<Record<string, string>>>>) =>
  Object.entries(entries)
    .flatMap(([theme, schemes]) =>
      Object.entries(schemes).map(
        ([key, target]) => `WHEN ${sqlLiteral(`${theme}|${key}`)} THEN ${sqlLiteral(target)}`,
      ),
    )
    .join('\n      ');

const schemeCases = tupleCases(LEGACY_SCHEME_REMAP);
const schemeModeCases = tupleCases(LEGACY_SCHEME_MODE_REMAP);

const mapTheme = (expr: string) => `pg_temp._rio_map_theme_id_0156(${expr})`;

// Only string entries are theme ids.  Rename and dedupe those, keeping the first occurrence,
// and carry every other JSON value through exactly as it was stored.
const rewriteAllowedArray = (arrayExpr: string) => `(
  SELECT COALESCE(jsonb_agg(elem ORDER BY ord), '[]'::jsonb)
  FROM (
    SELECT to_jsonb(mapped) AS elem, min(ord) AS ord
    FROM (
      SELECT ${mapTheme("item.elem #>> '{}'")} AS mapped, item.ord
      FROM jsonb_array_elements(${arrayExpr}) WITH ORDINALITY AS item(elem, ord)
      WHERE jsonb_typeof(item.elem) = 'string'
    ) AS mapped_items
    GROUP BY mapped
    UNION ALL
    SELECT item.elem, item.ord
    FROM jsonb_array_elements(${arrayExpr}) WITH ORDINALITY AS item(elem, ord)
    WHERE jsonb_typeof(item.elem) <> 'string'
  ) AS kept
)`;

const hasRenamedInArray = (arrayExpr: string) =>
  `jsonb_typeof(${arrayExpr}) = 'array' AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(${arrayExpr}) AS item(elem)
    WHERE jsonb_typeof(item.elem) = 'string' AND item.elem #>> '{}' IN ${RENAMED_LIST}
  )`;

export const m0156: Migration = {
  id: '0156_mos_theme_remap',
  sql: `
-- Let in-flight writes finish before taking the snapshots used by the updates below.
-- Readers can continue while the remap holds the write locks.
LOCK TABLE
  {{app}}.users, {{app}}.orgs, {{app}}.org_units, {{app}}.databases, {{app}}.views,
  {{app}}.shared_views, {{app}}.booking_pages, {{app}}.published_sites, {{app}}.organization_import_review
IN SHARE ROW EXCLUSIVE MODE;

CREATE OR REPLACE FUNCTION pg_temp._rio_map_theme_id_0156(tid text)
RETURNS text LANGUAGE sql IMMUTABLE AS $fn$
  SELECT CASE tid
    ${renameCases}
    ELSE tid
  END;
$fn$;

CREATE OR REPLACE FUNCTION pg_temp._rio_legacy_default_0156(new_theme text)
RETURNS text LANGUAGE sql IMMUTABLE AS $fn$
  SELECT CASE new_theme
    ${legacyDefaultCases}
    ELSE NULL
  END;
$fn$;

CREATE OR REPLACE FUNCTION pg_temp._rio_map_scheme_0156(new_theme text, raw_scheme text)
RETURNS text LANGUAGE sql IMMUTABLE AS $fn$
  SELECT CASE (new_theme || '|' || raw_scheme)
    ${schemeCases}
    ELSE NULL
  END;
$fn$;

CREATE OR REPLACE FUNCTION pg_temp._rio_map_scheme_mode_0156(new_theme text, raw_scheme text, raw_mode text)
RETURNS text LANGUAGE sql IMMUTABLE AS $fn$
  SELECT CASE (new_theme || '|' || raw_scheme || '|' || raw_mode)
    ${schemeModeCases}
    ELSE NULL
  END;
$fn$;

CREATE OR REPLACE FUNCTION pg_temp._rio_map_theme_object_0156(obj jsonb, theme_key text)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $fn$
DECLARE
  raw_theme text;
  new_theme text;
  raw_scheme text;
  raw_mode text;
  new_scheme text;
  res jsonb;
BEGIN
  IF jsonb_typeof(obj) <> 'object' THEN
    RETURN obj;
  END IF;
  raw_theme := obj ->> theme_key;
  IF raw_theme IS NULL THEN
    RETURN obj;
  END IF;
  new_theme := pg_temp._rio_map_theme_id_0156(raw_theme);
  IF pg_temp._rio_legacy_default_0156(new_theme) IS NULL THEN
    RETURN obj;
  END IF;
  raw_scheme := obj ->> 'scheme';
  raw_mode := obj ->> 'mode';
  res := obj;
  IF new_theme <> raw_theme THEN
    res := jsonb_set(res, ARRAY[theme_key], to_jsonb(new_theme));
  END IF;
  new_scheme := COALESCE(
    pg_temp._rio_map_scheme_mode_0156(
      new_theme,
      COALESCE(raw_scheme, pg_temp._rio_legacy_default_0156(new_theme)),
      raw_mode
    ),
    pg_temp._rio_map_scheme_0156(new_theme, raw_scheme),
    raw_scheme
  );
  IF new_scheme IS NULL AND theme_key = 'id' AND new_theme <> raw_theme THEN
    new_scheme := CASE new_theme
      ${renamedDefaultCases}
      ELSE NULL
    END;
  END IF;
  IF new_scheme IS NULL THEN
    new_scheme := CASE new_theme
      ${themeOnlySchemeCases}
      ELSE NULL
    END;
  END IF;
  IF new_scheme IS DISTINCT FROM raw_scheme THEN
    res := jsonb_set(res, ARRAY['scheme'], to_jsonb(new_scheme));
  END IF;
  RETURN res - 'mode';
END;
$fn$;

UPDATE {{app}}.users
SET preferences = pg_temp._rio_map_theme_object_0156(preferences, 'theme')
WHERE jsonb_typeof(preferences) = 'object'
  AND pg_temp._rio_map_theme_object_0156(preferences, 'theme') IS DISTINCT FROM preferences;

UPDATE {{app}}.orgs
SET settings = jsonb_set(
  settings,
  '{defaultTheme}',
  pg_temp._rio_map_theme_object_0156(settings -> 'defaultTheme', 'theme')
)
WHERE jsonb_typeof(settings -> 'defaultTheme') = 'object'
  AND pg_temp._rio_map_theme_object_0156(settings -> 'defaultTheme', 'theme') IS DISTINCT FROM (settings -> 'defaultTheme');

UPDATE {{app}}.orgs
SET settings = jsonb_set(settings, '{allowedThemes}', ${rewriteAllowedArray("settings -> 'allowedThemes'")})
WHERE ${hasRenamedInArray("settings -> 'allowedThemes'")};

UPDATE {{app}}.orgs
SET settings = jsonb_set(
  settings,
  '{unitPolicy,values,defaultTheme}',
  to_jsonb((${mapTheme("settings #>> '{unitPolicy,values,defaultTheme}'")})::text)
)
WHERE jsonb_typeof(settings #> '{unitPolicy,values,defaultTheme}') = 'string'
  AND settings #>> '{unitPolicy,values,defaultTheme}' IN ${RENAMED_LIST};

UPDATE {{app}}.orgs
SET settings = jsonb_set(
  settings,
  '{unitPolicy,values,allowedThemes}',
  ${rewriteAllowedArray("settings #> '{unitPolicy,values,allowedThemes}'")}
)
WHERE ${hasRenamedInArray("settings #> '{unitPolicy,values,allowedThemes}'")};

UPDATE {{app}}.org_units
SET policy = jsonb_set(policy, '{defaultTheme}', to_jsonb((${mapTheme("policy ->> 'defaultTheme'")})::text))
WHERE jsonb_typeof(policy -> 'defaultTheme') = 'string'
  AND policy ->> 'defaultTheme' IN ${RENAMED_LIST};

UPDATE {{app}}.org_units
SET policy = jsonb_set(policy, '{allowedThemes}', ${rewriteAllowedArray("policy -> 'allowedThemes'")})
WHERE ${hasRenamedInArray("policy -> 'allowedThemes'")};

UPDATE {{app}}.databases
SET settings = jsonb_set(
  settings,
  '{theme}',
  pg_temp._rio_map_theme_object_0156(settings -> 'theme', 'id')
)
WHERE jsonb_typeof(settings -> 'theme') = 'object'
  AND pg_temp._rio_map_theme_object_0156(settings -> 'theme', 'id') IS DISTINCT FROM (settings -> 'theme');

UPDATE {{app}}.views
SET config = jsonb_set(
  config,
  '{form,theme}',
  pg_temp._rio_map_theme_object_0156(config #> '{form,theme}', 'id')
)
WHERE jsonb_typeof(config #> '{form,theme}') = 'object'
  AND pg_temp._rio_map_theme_object_0156(config #> '{form,theme}', 'id') IS DISTINCT FROM (config #> '{form,theme}');

UPDATE {{app}}.shared_views
SET settings = jsonb_set(
  settings,
  '{theme}',
  pg_temp._rio_map_theme_object_0156(settings -> 'theme', 'id')
)
WHERE jsonb_typeof(settings -> 'theme') = 'object'
  AND pg_temp._rio_map_theme_object_0156(settings -> 'theme', 'id') IS DISTINCT FROM (settings -> 'theme');

UPDATE {{app}}.booking_pages
SET settings = jsonb_set(
  settings,
  '{theme}',
  pg_temp._rio_map_theme_object_0156(settings -> 'theme', 'id')
)
WHERE jsonb_typeof(settings -> 'theme') = 'object'
  AND pg_temp._rio_map_theme_object_0156(settings -> 'theme', 'id') IS DISTINCT FROM (settings -> 'theme');

UPDATE {{app}}.published_sites
SET settings = jsonb_set(
  settings,
  '{theme}',
  pg_temp._rio_map_theme_object_0156(settings -> 'theme', 'id')
)
WHERE jsonb_typeof(settings -> 'theme') = 'object'
  AND pg_temp._rio_map_theme_object_0156(settings -> 'theme', 'id') IS DISTINCT FROM (settings -> 'theme');

UPDATE {{app}}.organization_import_review
SET detail = jsonb_set(
  detail,
  '{settings,theme}',
  pg_temp._rio_map_theme_object_0156(detail #> '{settings,theme}', 'id')
)
WHERE jsonb_typeof(detail #> '{settings,theme}') = 'object'
  AND pg_temp._rio_map_theme_object_0156(detail #> '{settings,theme}', 'id') IS DISTINCT FROM (detail #> '{settings,theme}');

DROP FUNCTION pg_temp._rio_map_theme_object_0156(jsonb, text);
DROP FUNCTION pg_temp._rio_map_scheme_mode_0156(text, text, text);
DROP FUNCTION pg_temp._rio_map_scheme_0156(text, text);
DROP FUNCTION pg_temp._rio_legacy_default_0156(text);
DROP FUNCTION pg_temp._rio_map_theme_id_0156(text);
`,
};
