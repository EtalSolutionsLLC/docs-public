#!/usr/bin/env python3
"""Offline migration regressions using a new, unexposed PostgreSQL container.

Run: python3 tests/pm-postgres-identities.test.py [--corp-worker PATH]
No environment database credentials or existing containers are used.
"""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
import uuid

ROOT = Path(__file__).resolve().parents[1]
CORP = None
if '--corp-worker' in sys.argv:
    index = sys.argv.index('--corp-worker')
    CORP = Path(sys.argv[index + 1]).resolve()
    del sys.argv[index:index + 2]
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('planner', ROOT / 'pm-postgres-migration-plan.py')
planner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(planner)


def call(args, **kw):
    return subprocess.run(args, text=True, capture_output=True, **kw)


class Identities(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.container = 'pm-migration-test-' + uuid.uuid4().hex[:12]
        result = call(['docker', 'run', '--detach', '--rm', '--network', 'none',
                       '--name', cls.container, '--tmpfs', '/var/lib/postgresql',
                       '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', 'postgres:18-alpine'])
        if result.returncode:
            raise RuntimeError(result.stderr)
        cls.addClassCleanup(lambda: call(['docker', 'rm', '--force', cls.container]))
        for _ in range(100):
            if call(['docker', 'exec', cls.container, 'pg_isready', '-U', 'postgres']).returncode == 0:
                break
            time.sleep(.1)
        else:
            raise RuntimeError('Disposable PostgreSQL did not become ready')

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.directory = self.root / 'migrations'
        self.directory.mkdir()
        self.share = self.root / 'share'
        (self.share / 'foundations').mkdir(parents=True)
        self.catalog = {'format': 1, 'migrations': {}}
        self.manifest = {'format': 1, 'application': 'alpha', 'migrations': []}
        self.database = 'test_' + uuid.uuid4().hex[:12]
        self.assertEqual(self.sql('CREATE DATABASE ' + self.database + ';', database='postgres').returncode, 0)

    def command(self, database=None):
        return ['docker', 'exec', '-i', self.container, 'psql', '-X', '-U', 'postgres',
                '-d', database or self.database, '-v', 'ON_ERROR_STOP=1', '-At']

    def sql(self, sql, database=None, transaction=False):
        command = self.command(database) + (['--single-transaction'] if transaction else []) + ['-f', '-']
        return call(command, input=sql)

    def scalar(self, sql):
        result = self.sql(sql)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout.strip()

    def add(self, order, name, sql, **extra):
        (self.directory / name).write_text(sql)
        self.manifest['migrations'].append({'order': order, 'id': name, 'file': name, **extra})

    def program(self):
        (self.directory / 'portmason.json').write_text(json.dumps(self.manifest))
        (self.share / 'foundations/migration-catalog.json').write_text(json.dumps(self.catalog))
        return planner.render(planner.plan(self.directory, self.share))

    def run_plan(self, success=True):
        result = self.sql(self.program(), transaction=True)
        self.assertEqual(result.returncode == 0, success, result.stderr)
        return result

    def test_shared_foundation_namespaces_order_and_repeat(self):
        sql = 'CREATE TABLE shared_identity(id int);'
        (self.share / 'foundation.sql').write_text(sql)
        identity = 'foundation:test:stable'
        self.catalog['migrations'][identity] = {'file': 'foundation.sql', 'sha256': hashlib.sha256(sql.encode()).hexdigest()}
        self.add(20, '001_later.sql', 'CREATE TABLE alpha_table(id int REFERENCES shared_identity_unique(id));')
        self.add(10, '999_first.sql', 'CREATE TABLE shared_identity_unique(id int PRIMARY KEY);')
        self.manifest['migrations'].append({'order': 0, 'foundation': identity})
        self.run_plan()
        before = self.scalar('SELECT row_to_json(m) FROM public.portmason_schema_migrations m ORDER BY version;')
        self.run_plan()
        self.assertEqual(before, self.scalar('SELECT row_to_json(m) FROM public.portmason_schema_migrations m ORDER BY version;'))
        self.manifest['application'] = 'beta'
        self.manifest['migrations'] = [{'order': 0, 'foundation': identity}]
        for p in self.directory.glob('*.sql'):
            p.unlink()
        self.add(1, '001_later.sql', 'CREATE TABLE beta_table(id int);')
        self.run_plan()
        self.assertEqual(self.scalar('SELECT count(*) FROM public.portmason_schema_migrations;'), '4')

    def test_exact_legacy_adoption_preserves_history_and_checksums(self):
        sql = 'CREATE TABLE adopted(id int);'
        digest = hashlib.sha256(sql.encode()).hexdigest()
        self.add(1, 'old.sql', sql, legacy=[{'version': 'old.sql', 'sha256': digest}])
        self.sql(planner.render([]), transaction=True)
        self.assertEqual(self.sql(sql + f"INSERT INTO public.portmason_schema_migrations VALUES ('old.sql','{digest}','2020-01-01','old_actor');").returncode, 0)
        before = self.scalar("SELECT row_to_json(m) FROM public.portmason_schema_migrations m WHERE version='old.sql';")
        self.run_plan()
        self.assertEqual(before, self.scalar("SELECT row_to_json(m) FROM public.portmason_schema_migrations m WHERE version='old.sql';"))
        self.assertEqual(self.scalar("SELECT applied_by FROM public.portmason_schema_migrations WHERE version='app:alpha:old.sql';"), 'old_actor')
        self.sql("UPDATE public.portmason_schema_migrations SET checksum_sha256=repeat('0',64) WHERE version='old.sql';")
        self.assertIn('checksum mismatch', self.run_plan(False).stderr)

    def test_canonical_drift_rejected_before_any_sql(self):
        self.add(2, 'first.sql', 'CREATE TABLE one(id int);')
        self.run_plan()
        (self.directory / 'first.sql').write_text('CREATE TABLE changed(id int);')
        self.add(1, 'new.sql', 'CREATE TABLE should_not_exist(id int);')
        self.run_plan(False)
        self.assertEqual(self.scalar("SELECT to_regclass('should_not_exist') IS NULL;"), 't')

    def test_failure_rolls_back_sql_and_ledger(self):
        self.add(1, 'first.sql', 'CREATE TABLE rolled_back(id int);')
        self.add(2, 'bad.sql', 'SELECT 1/0;')
        self.run_plan(False)
        self.assertEqual(self.scalar("SELECT to_regclass('rolled_back') IS NULL AND to_regclass('portmason_schema_migrations') IS NULL;"), 't')
        (self.directory / 'bad.sql').write_text('SELECT 1;')
        self.run_plan()

    def test_interrupt_rolls_back_and_retry_succeeds(self):
        self.add(1, 'first.sql', 'CREATE TABLE interrupted(id int); SELECT pg_sleep(30);')
        process = subprocess.Popen(self.command() + ['--single-transaction', '-f', '-'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.addCleanup(lambda: process.poll() is None and process.kill())
        process.stdin.write(self.program())
        process.stdin.close()
        for _ in range(100):
            pid = self.scalar("SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND query='SELECT pg_sleep(30);' AND state='active';")
            if pid:
                self.scalar('SELECT pg_terminate_backend(' + pid + ');')
                break
            time.sleep(.05)
        else:
            self.fail('Migration never reached interruption point')
        process.wait(timeout=10)
        process.stdout.close()
        process.stderr.close()
        self.assertNotEqual(process.returncode, 0)
        self.assertEqual(self.scalar("SELECT to_regclass('interrupted') IS NULL;"), 't')
        (self.directory / 'first.sql').write_text('CREATE TABLE interrupted(id int);')
        self.run_plan()

    def test_concurrent_deploys_apply_once(self):
        self.add(1, 'once.sql', 'CREATE TABLE once_only(id int); SELECT pg_sleep(0.2);')
        program = self.program()
        processes = [subprocess.Popen(self.command() + ['--single-transaction', '-f', '-'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) for _ in range(2)]
        for p in processes:
            p.stdin.write(program)
            p.stdin.close()
        for p in processes:
            p.wait(timeout=10)
            self.assertEqual(p.returncode, 0, p.stderr.read())
            p.stdout.close()
            p.stderr.close()
        self.assertEqual(self.scalar('SELECT count(*) FROM public.portmason_schema_migrations;'), '1')

    def test_validation_fails_closed(self):
        self.add(1, 'ok.sql', 'SELECT 1;')
        self.program()
        for sql in ('BEGIN; SELECT 1;', 'COMMIT;', "SELECT 1; \\quit", 'SELECT 1', '/* unclosed', "SELECT 'unclosed", 'SET standard_conforming_strings=off;'):
            with self.subTest(sql=sql), self.assertRaises(ValueError):
                planner.validate_sql(sql)
        planner.validate_sql("DO $body$ BEGIN PERFORM 1; END $body$; -- COMMIT;\n SELECT 'COMMIT;';")
        self.manifest['migrations'].append(dict(self.manifest['migrations'][0]))
        with self.assertRaises(ValueError):
            self.program()
        self.manifest['migrations'].pop()
        (self.directory / 'extra.sql').write_text('SELECT 2;')
        with self.assertRaises(ValueError):
            self.program()

    def test_foundation_source_and_historical_copy_are_pinned(self):
        sql = 'CREATE TABLE pinned(id int);'
        path = self.share / 'foundation.sql'
        path.write_text(sql)
        historical = self.directory / '009_old.sql'
        historical.write_text('-- historical header\n' + sql)
        item = {'file': 'foundation.sql', 'sha256': planner.checksum(path),
                'legacy': [{'version': historical.name, 'sha256': planner.checksum(historical)}]}
        self.catalog['migrations']['foundation:test:one'] = item
        self.manifest['migrations'] = [{'order': 1, 'foundation': 'foundation:test:one', 'historical_file': historical.name}]
        self.program()
        historical.write_text(sql)
        with self.assertRaisesRegex(ValueError, 'Historical copy checksum'):
            self.program()
        historical.write_text('-- historical header\n' + sql)
        path.write_text(sql + ' SELECT 1;')
        with self.assertRaisesRegex(ValueError, 'Foundation source checksum'):
            self.program()

    def test_both_entrypoints_route_manifest_and_legacy_rollback(self):
        for entrypoint in ('pm-deploy-postgres', 'pm-deploy-db-postgres'):
            with self.subTest(entrypoint=entrypoint):
                self.sql('DROP SCHEMA public CASCADE; CREATE SCHEMA public;')
                self.manifest['migrations'] = []
                self.add(1, 'wrapper.sql', 'CREATE TABLE wrapper_test(id int);')
                self.program()
                env = {**os.environ, 'PORTMASON_SHARE': str(ROOT), 'SCRIPT_DIR': str(self.root), 'DB_MIGRATIONS_DIR': str(self.directory), 'TEST_CONTAINER': self.container, 'TEST_DATABASE': self.database, 'ENTRYPOINT': entrypoint}
                script = '''source "$PORTMASON_SHARE/tests/support/definitions.sh"
pm_test_load_definitions "$PORTMASON_SHARE/$ENTRYPOINT"
log() { :; }
db_rt() { docker exec -i "$TEST_CONTAINER" psql -X -U postgres -d "$TEST_DATABASE" -v ON_ERROR_STOP=1 "$@"; }
pm_postgres_apply_migrations
'''
                result = call(['bash', '-c', script], env=env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.scalar("SELECT version FROM public.portmason_schema_migrations;"), 'app:alpha:wrapper.sql')
                self.sql('DROP SCHEMA public CASCADE; CREATE SCHEMA public;')
                (self.directory / 'portmason.json').unlink()
                # Force ledger insertion to fail after valid SQL, exercising atomic recording.
                self.sql(planner.render([]), transaction=True)
                self.sql("ALTER TABLE public.portmason_schema_migrations ADD CHECK (version <> 'wrapper.sql');")
                result = call(['bash', '-c', script], env=env)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(self.scalar("SELECT to_regclass('wrapper_test') IS NULL;"), 't')

    @unittest.skipUnless(CORP, 'Pass --corp-worker to verify the real application history')
    def test_real_corp_worker_fresh_shared_and_recovered(self):
        directory = CORP / 'db/migrations'
        program = planner.render(planner.plan(directory, ROOT))
        self.assertEqual(self.sql(program, transaction=True).returncode, 0)
        self.assertEqual(self.sql(program, transaction=True).returncode, 0)
        self.assertEqual(self.scalar('SELECT count(*) FROM public.portmason_schema_migrations;'), '15')
        self.sql('DROP SCHEMA public CASCADE; CREATE SCHEMA public;')
        # Existing shared foundation installed by another application.
        catalog = planner.read_json(ROOT / 'foundations/migration-catalog.json')
        bootstrap = planner.render([])
        for identity, item in catalog['migrations'].items():
            old = item['legacy'][0]
            bootstrap += (ROOT / item['file']).read_text() + '\n'
            bootstrap += f"INSERT INTO public.portmason_schema_migrations VALUES ({planner.literal(old['version'])},{planner.literal(old['sha256'])},'2020-01-01','legacy_actor');\n"
        self.assertEqual(self.sql(bootstrap, transaction=True).returncode, 0)
        self.assertEqual(self.sql(program, transaction=True).returncode, 0)
        self.assertEqual(self.scalar("SELECT has_table_privilege('corp_services_api','account_authenticators','INSERT');"), 't')
        self.sql('DROP SCHEMA public CASCADE; CREATE SCHEMA public;')
        # Reconstruct the recovered baseline: all 001-014, plus the original
        # account-security ledger entry. Exact old rows must survive adoption.
        bootstrap = planner.render([])
        for path in sorted(directory.glob('*.sql')):
            if path.name.startswith('015_'):
                continue
            bootstrap += path.read_text() + '\n'
            bootstrap += f"INSERT INTO public.portmason_schema_migrations VALUES ({planner.literal(path.name)},'{hashlib.sha256(path.read_bytes()).hexdigest()}','2020-01-01','legacy_actor');\n"
        bootstrap += "INSERT INTO public.portmason_schema_migrations VALUES ('004_foundation_account_security.sql','2cbfea91bf3efea7fab471189035cd41a5774f52d18c1055984ab4225f74f839','2019-01-01','original_actor');"
        result = self.sql(bootstrap, transaction=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        before = self.scalar("SELECT row_to_json(m) FROM public.portmason_schema_migrations m ORDER BY version;")
        result = self.sql(program, transaction=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        after = self.scalar("SELECT row_to_json(m) FROM public.portmason_schema_migrations m WHERE version NOT LIKE 'app:%' AND version NOT LIKE 'foundation:%' ORDER BY version;")
        self.assertEqual(before, after)
        self.assertEqual(self.scalar('SELECT count(*) FROM public.portmason_schema_migrations;'), '30')


if __name__ == '__main__':
    unittest.main(verbosity=2)
