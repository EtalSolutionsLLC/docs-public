#!/usr/bin/env python3
"""Validate immutable migration inputs and emit one transactional psql program.

No database access. Only an explicit manifest opts an application into namespaced
identities. Alias checksums are exact file hashes, never normalized SQL hashes.
"""
import argparse
import hashlib
import json
import re
import sys
from pathlib import Path


def require(ok, message):
    if not ok:
        raise ValueError(message)


def literal(value):
    return "'" + value.replace("'", "''") + "'"


def read_json(path):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            require(key not in result, f"Duplicate JSON key: {key}")
            result[key] = value
        return result
    return json.loads(path.read_text(), object_pairs_hook=unique)


def safe_file(root, name):
    require(isinstance(name, str) and name and not Path(name).is_absolute(),
            f"Expected relative migration path: {name}")
    path = (root / name).resolve()
    require(path.is_relative_to(root.resolve()) and path.is_file(),
            f"Missing or escaping migration path: {name}")
    return path


def checksum(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def sql_tokens(sql):
    """Strip quoted bodies/comments before rejecting transaction or psql control.

    This is deliberately conservative: SQL-standard BEGIN ATOMIC function bodies
    must use dollar quoting instead. Backslashes outside literals are forbidden.
    """
    i, tokens = 0, []
    while i < len(sql):
        if sql[i].isspace():
            i += 1
        elif sql.startswith('--', i):
            j = sql.find('\n', i)
            i = len(sql) if j < 0 else j + 1
        elif sql.startswith('/*', i):
            depth = 1
            i += 2
            while depth and i < len(sql):
                if sql.startswith('/*', i):
                    depth += 1
                    i += 2
                elif sql.startswith('*/', i):
                    depth -= 1
                    i += 2
                else:
                    i += 1
            require(not depth, 'Unterminated SQL comment')
        elif sql[i] in "'\"":
            quote = sql[i]
            escape = quote == "'" and i > 0 and sql[i - 1] in 'eE' and (i < 2 or not (sql[i - 2].isalnum() or sql[i - 2] == '_'))
            i += 1
            while i < len(sql):
                if escape and sql[i] == '\\':
                    i += 2
                elif sql[i] == quote:
                    i += 1
                    if i < len(sql) and sql[i] == quote:
                        i += 1
                    else:
                        break
                else:
                    i += 1
            else:
                raise ValueError('Unterminated SQL quoted string or identifier')
            tokens.append('<quoted>')
        elif sql[i] == '$' and (m := re.match(r'\$(?:[A-Za-z_][A-Za-z_0-9]*)?\$', sql[i:])):
            delimiter = m.group()
            j = sql.find(delimiter, i + len(delimiter))
            require(j >= 0, 'Unterminated SQL dollar quote')
            i = j + len(delimiter)
            tokens.append('<body>')
        elif sql[i] == '\\':
            raise ValueError('psql commands are not allowed in transactional migrations')
        elif m := re.match(r'[A-Za-z_][A-Za-z_0-9$]*', sql[i:]):
            tokens.append(m.group().upper())
            i += len(m.group())
        else:
            tokens.append(sql[i])
            i += 1
    return tokens


def validate_sql(sql):
    tokens = sql_tokens(sql)
    starts = [0] + [i + 1 for i, t in enumerate(tokens) if t == ';']
    forbidden = {'BEGIN', 'COMMIT', 'END', 'ROLLBACK', 'ABORT', 'START',
                 'SAVEPOINT', 'RELEASE', 'PREPARE'}
    for i in starts:
        if i < len(tokens):
            require(tokens[i] not in forbidden, 'Migration must not control transactions')
            end = tokens.index(';', i) if ';' in tokens[i:] else len(tokens)
            require(not (tokens[i] in {'SET', 'RESET'} and ('STANDARD_CONFORMING_STRINGS' in tokens[i:end] or 'ALL' in tokens[i:end])),
                    'Migration must not change SQL string parsing')
    # One final terminator prevents accidental joining with the ledger INSERT.
    require(not tokens or tokens[-1] == ';', 'Migration must end with a semicolon')


def aliases(items):
    result = {}
    for item in items:
        name, digest = item['version'], item['sha256']
        require(re.fullmatch(r'[A-Za-z0-9_.-]+\.sql', name) is not None,
                f'Invalid legacy version: {name}')
        require(re.fullmatch('[0-9a-f]{64}', digest) is not None,
                f'Invalid legacy checksum: {name}')
        require(name not in result, f'Duplicate legacy alias: {name}')
        result[name] = digest
    return result


def plan(directory, share):
    manifest = read_json(directory / 'portmason.json')
    require(manifest['format'] == 1, 'Unsupported migration manifest format')
    app = manifest['application']
    require(re.fullmatch('[a-z][a-z0-9-]*', app) is not None,
            'Application namespace must be a stable lowercase identifier')
    catalog = read_json(share / 'foundations/migration-catalog.json')
    require(catalog['format'] == 1, 'Unsupported foundation catalog format')
    result, seen_orders, seen_ids, covered, all_aliases = [], set(), set(), set(), {}
    for entry in manifest['migrations']:
        order = entry['order']
        require(type(order) is int and order >= 0 and order not in seen_orders,
                f'Invalid or duplicate execution order: {order}')
        seen_orders.add(order)
        if 'foundation' in entry:
            require('file' not in entry and 'id' not in entry and 'legacy' not in entry,
                    'Foundation definitions belong in the shared catalog')
            identity = entry['foundation']
            require(identity.startswith('foundation:'), 'Invalid foundation identity')
            definition = catalog['migrations'][identity]
            path = safe_file(share, definition['file'])
            data = path.read_bytes()
            digest = hashlib.sha256(data).hexdigest()
            require(digest == definition['sha256'],
                    f'Foundation source checksum mismatch: {identity}')
            legacy = aliases(definition.get('legacy', []))
            if 'historical_file' in entry:
                name = entry['historical_file']
                historical = safe_file(directory, name)
                require(name in legacy and checksum(historical) == legacy[name],
                        f'Historical copy checksum mismatch: {name}')
                require(name not in covered, f'Duplicate historical file: {name}')
                covered.add(name)
        else:
            name = entry['file']
            require(re.fullmatch(r'[A-Za-z0-9_.-]+\.sql', entry['id']) is not None,
                    'Invalid application migration identity')
            identity = 'app:' + app + ':' + entry['id']
            path = safe_file(directory, name)
            require(name not in covered, f'Duplicate migration file: {name}')
            covered.add(name)
            data = path.read_bytes()
            digest = hashlib.sha256(data).hexdigest()
            legacy = aliases(entry.get('legacy', []))
            # Application aliases represent the identical immutable SQL file.
            require(all(old_digest == digest for old_digest in legacy.values()),
                    f'Application alias checksum mismatch: {identity}')
        require(identity not in seen_ids, f'Duplicate migration identity: {identity}')
        seen_ids.add(identity)
        for name in legacy:
            require(name not in all_aliases, f'Legacy alias belongs to multiple identities: {name}')
            all_aliases[name] = identity
        require(not path.name.endswith('.notx.sql'),
                f'Nontransactional migration cannot use the atomic runner: {path.name}')
        sql = data.decode('utf-8')
        validate_sql(sql)
        result.append((order, identity, digest, legacy, sql))
    actual = {p.name for p in directory.glob('*.sql')}
    require(actual == covered, f'Manifest SQL coverage mismatch: {sorted(actual ^ covered)}')
    return sorted(result)


def render(entries):
    lines = [r'\set ON_ERROR_STOP on', 'SET LOCAL standard_conforming_strings = on;',
             # Serialize all manifests sharing this database, including first install.
             "SELECT pg_advisory_xact_lock(174812321, 1);",
             '''CREATE TABLE IF NOT EXISTS public.portmason_schema_migrations (
    version text PRIMARY KEY, checksum_sha256 text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now(),
    applied_by text NOT NULL DEFAULT current_user
);
LOCK TABLE public.portmason_schema_migrations IN SHARE ROW EXCLUSIVE MODE;''']
    expected = {}
    for _, identity, digest, legacy, _ in entries:
        expected[identity] = digest
        expected.update(legacy)
    if expected:
        values = ',\n'.join('(' + literal(k) + ',' + literal(v) + ')' for k, v in expected.items())
        lines.append('''DO $pm_check$
DECLARE bad text;
BEGIN
  SELECT m.version INTO bad
  FROM public.portmason_schema_migrations m
  JOIN (VALUES ''' + values + ''') expected(version, checksum_sha256) USING (version)
  WHERE m.checksum_sha256 <> expected.checksum_sha256 LIMIT 1;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'Migration checksum mismatch: %', bad;
  END IF;
END $pm_check$;''')
    for _, identity, digest, legacy, sql in entries:
        keys = ','.join(literal(k) for k in [identity, *legacy])
        lines.extend([
            f"SELECT NOT EXISTS (SELECT 1 FROM public.portmason_schema_migrations WHERE version IN ({keys})) AS pm_run \\gset",
            r'\if :pm_run', sql, r'\endif',
            # An adopted identity inherits its original application time and actor.
            f'''INSERT INTO public.portmason_schema_migrations(version, checksum_sha256, applied_at, applied_by)
SELECT {literal(identity)}, {literal(digest)},
  COALESCE((SELECT applied_at FROM public.portmason_schema_migrations WHERE version IN ({keys}) ORDER BY applied_at, version LIMIT 1), now()),
  COALESCE((SELECT applied_by FROM public.portmason_schema_migrations WHERE version IN ({keys}) ORDER BY applied_at, version LIMIT 1), current_user)
WHERE NOT EXISTS (SELECT 1 FROM public.portmason_schema_migrations WHERE version = {literal(identity)});'''])
    return '\n'.join(lines) + '\n'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--directory', type=Path)
    parser.add_argument('--share', type=Path)
    parser.add_argument('--validate-file', type=Path)
    args = parser.parse_args()
    try:
        if args.validate_file:
            validate_sql(args.validate_file.read_text())
        else:
            require(args.directory is not None and args.share is not None, 'Directory and share required')
            # Validate the entire plan before writing any executable output.
            sys.stdout.write(render(plan(args.directory, args.share)))
    except (ValueError, KeyError, TypeError, OSError) as error:
        print(f'Migration plan rejected: {error}', file=sys.stderr)
        return 2
    return 0


if __name__ == '__main__':
    sys.exit(main())
