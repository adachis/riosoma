import type { Migration } from '@riosoma/db';

const RETIRED = [
  ['colorful-minimalist', { id: 'london', scheme: 'signal' }],
  ['kicks', { id: 'brutalist-neo', scheme: 'signal-jade' }],
  ['maximalist-lite', { id: 'maximalist', scheme: 'oi-prime' }],
  ['pixel-art-game', { id: 'retro-game-manual', scheme: 'booklet' }],
  ['shabby-chic', { id: 'victorian', scheme: 'parlour' }],
] as const;
const RETIRED_LIST = `(${RETIRED.map(([id]) => `'${id}'`).join(', ')})`;

const mapTheme = (expr: string, part: 'id' | 'scheme' = 'id') => `CASE ${expr}
${RETIRED.map(([id, replacement]) => `  WHEN '${id}' THEN '${replacement[part]}'`).join('\n')}
  ELSE ${part === 'id' ? expr : 'NULL'}
END`;

const rewriteAllowedArray = (arrayExpr: string) => `(
  SELECT COALESCE(jsonb_agg(mapped ORDER BY first_ord), '[]'::jsonb)
  FROM (
    SELECT mapped, min(ord) AS first_ord
    FROM (
      SELECT ${mapTheme('elem')} AS mapped, ord
      FROM jsonb_array_elements_text(${arrayExpr}) WITH ORDINALITY AS item(elem, ord)
    ) AS mapped_items
    GROUP BY mapped
  ) AS deduped
)`;

const hasRetiredInArray = (arrayExpr: string) =>
  `jsonb_typeof(${arrayExpr}) = 'array' AND EXISTS (
    SELECT 1 FROM jsonb_array_elements_text(${arrayExpr}) AS item(elem)
    WHERE item.elem IN ${RETIRED_LIST}
  )`;

export const m0151: Migration = {
  id: '0151_retire_five_themes',
  sql: `
UPDATE {{app}}.users
SET preferences = (preferences - 'scheme' - 'mode') || jsonb_build_object('theme', ${mapTheme("preferences ->> 'theme'")})
WHERE jsonb_typeof(preferences) = 'object'
  AND preferences ->> 'theme' IN ${RETIRED_LIST};

UPDATE {{app}}.orgs
SET settings = jsonb_set(
  settings,
  '{defaultTheme}',
  ((settings -> 'defaultTheme') - 'scheme' - 'mode') || jsonb_build_object('theme', ${mapTheme("settings -> 'defaultTheme' ->> 'theme'")})
)
WHERE jsonb_typeof(settings -> 'defaultTheme') = 'object'
  AND settings -> 'defaultTheme' ->> 'theme' IN ${RETIRED_LIST};

UPDATE {{app}}.orgs
SET settings = jsonb_set(settings, '{allowedThemes}', ${rewriteAllowedArray("settings -> 'allowedThemes'")})
WHERE ${hasRetiredInArray("settings -> 'allowedThemes'")};

UPDATE {{app}}.orgs
SET settings = jsonb_set(
  settings,
  '{unitPolicy,values,defaultTheme}',
  to_jsonb((${mapTheme("settings #>> '{unitPolicy,values,defaultTheme}'")})::text)
)
WHERE jsonb_typeof(settings #> '{unitPolicy,values,defaultTheme}') = 'string'
  AND settings #>> '{unitPolicy,values,defaultTheme}' IN ${RETIRED_LIST};

UPDATE {{app}}.orgs
SET settings = jsonb_set(
  settings,
  '{unitPolicy,values,allowedThemes}',
  ${rewriteAllowedArray("settings #> '{unitPolicy,values,allowedThemes}'")}
)
WHERE ${hasRetiredInArray("settings #> '{unitPolicy,values,allowedThemes}'")};

UPDATE {{app}}.org_units
SET policy = jsonb_set(policy, '{defaultTheme}', to_jsonb((${mapTheme("policy ->> 'defaultTheme'")})::text))
WHERE jsonb_typeof(policy -> 'defaultTheme') = 'string'
  AND policy ->> 'defaultTheme' IN ${RETIRED_LIST};

UPDATE {{app}}.org_units
SET policy = jsonb_set(policy, '{allowedThemes}', ${rewriteAllowedArray("policy -> 'allowedThemes'")})
WHERE ${hasRetiredInArray("policy -> 'allowedThemes'")};

UPDATE {{app}}.databases
SET settings = jsonb_set(
  settings,
  '{theme}',
  ((settings -> 'theme') - 'scheme' - 'mode') || jsonb_build_object('id', ${mapTheme("settings -> 'theme' ->> 'id'")})
)
WHERE jsonb_typeof(settings -> 'theme') = 'object'
  AND settings -> 'theme' ->> 'id' IN ${RETIRED_LIST};

UPDATE {{app}}.views
SET config = jsonb_set(
  config,
  '{form,theme}',
  ((config #> '{form,theme}') - 'mode') || jsonb_build_object(
    'id', ${mapTheme("config #>> '{form,theme,id}'")},
    'scheme', ${mapTheme("config #>> '{form,theme,id}'", 'scheme')}
  )
)
WHERE jsonb_typeof(config #> '{form,theme}') = 'object'
  AND config #>> '{form,theme,id}' IN ${RETIRED_LIST};

UPDATE {{app}}.shared_views
SET settings = jsonb_set(
  settings,
  '{theme}',
  ((settings -> 'theme') - 'scheme' - 'mode') || jsonb_build_object('id', ${mapTheme("settings -> 'theme' ->> 'id'")})
)
WHERE jsonb_typeof(settings -> 'theme') = 'object'
  AND settings -> 'theme' ->> 'id' IN ${RETIRED_LIST};

UPDATE {{app}}.booking_pages
SET settings = jsonb_set(
  settings,
  '{theme}',
  ((settings -> 'theme') - 'scheme' - 'mode') || jsonb_build_object('id', ${mapTheme("settings -> 'theme' ->> 'id'")})
)
WHERE jsonb_typeof(settings -> 'theme') = 'object'
  AND settings -> 'theme' ->> 'id' IN ${RETIRED_LIST};

UPDATE {{app}}.published_sites
SET settings = jsonb_set(
  settings,
  '{theme}',
  ((settings -> 'theme') - 'scheme' - 'mode') || jsonb_build_object('id', ${mapTheme("settings -> 'theme' ->> 'id'")})
)
WHERE jsonb_typeof(settings -> 'theme') = 'object'
  AND settings -> 'theme' ->> 'id' IN ${RETIRED_LIST};

UPDATE {{app}}.organization_import_review
SET detail = jsonb_set(
  detail,
  '{settings,theme}',
  ((detail #> '{settings,theme}') - 'scheme' - 'mode') || jsonb_build_object('id', ${mapTheme("detail #>> '{settings,theme,id}'")})
)
WHERE jsonb_typeof(detail #> '{settings,theme}') = 'object'
  AND detail #>> '{settings,theme,id}' IN ${RETIRED_LIST};
`,
};
