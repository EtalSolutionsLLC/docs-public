# PostgreSQL migration identities

An application opts in with `db/migrations/portmason.json` (format 1). The
`application` name is permanent; do not include an environment or deployment
name. Application entries have an immutable `id`, a relative `file`, and a
separate integer `order`. Every top-level SQL file must be accounted for. A new
migration requires a manifest entry; undeclared SQL fails before database access.

Foundation entries reference an identity in `foundations/migration-catalog.json`.
That catalog owns the SQL path and its exact SHA-256. Applications consume these
shared files directly and do not copy or renumber new foundation migrations.
Do not change SQL behind an existing identity, even for a package upgrade.
Publish a new immutable file and identity for a changed migration.

Ledger keys are `app:<application>:<id>` and `foundation:<foundation>:<id>`.
The existing `public.portmason_schema_migrations` schema remains unchanged.
No historical row is deleted, renamed, or assigned a different checksum.

## Explicit legacy adoption

Legacy aliases contain an exact filename and SHA-256. The initial catalog was
verified against the authoritative foundation source, corp-worker 009/011/012/013,
and NFT Studio 001/002/003/004. Only comment headers and surrounding whitespace
differ in those copies. No normalization or fuzzy matching happens at runtime.
An existing alias satisfies its foundation identity only when its recorded hash
matches the pinned alias hash. All present aliases are checked, even when the
canonical identity is already recorded. Any disagreement aborts the entire plan.

Application aliases are explicit manifest assertions of legacy ownership and
must match the exact application file bytes. Never infer ownership of an
ambiguous historical filename across applications. Add an alias only after
checking its provenance; otherwise reconcile it separately before adopting.

Adoption adds the canonical key with the canonical checksum and the earliest
matching legacy row's timestamp and actor. Original alias rows remain the audit
record. Historical local SQL copies remain immutable and checksum-checked but
are not executed by the namespaced runner.

## Transaction and ordering contract

The full namespaced migration phase executes in one PostgreSQL transaction.
A database-wide transaction advisory lock serializes participating runners; a
ledger lock also protects recording. All existing checksums are checked before
any migration SQL runs. SQL and ledger INSERTs commit together; SQL errors,
ledger failures, and connection loss roll back the phase. Retry the deployment.
Execution follows explicit `order`, not the identity or filename.

The manifest runner rejects transaction control, psql commands, and `.notx.sql`.
Its SQL validator is conservative, supporting ordinary SQL plus dollar-quoted
function and DO bodies. Nontransactional work must be handled separately.
Only the migration phase is atomic; seeds and project deployment hooks retain
existing behavior outside this transaction. A long plan holds its locks until
all pending migrations complete.

Projects without a manifest retain legacy filename identities and numbered
ordering. Their transactional migrations now record the ledger in the same
transaction as SQL. Existing `.notx.sql` retains its non-atomic behavior.
Legacy runners do not participate in the new advisory-lock protocol. Update
shared tooling before activating manifests, and do not run old and new tooling
concurrently against the same database. Do not revert an adopted application to
an older filename-only runner: new namespaced migrations have no bare-name row.

Shared SQL may already have run for a different application. Application-specific
permissions therefore belong in application migrations. Corp-worker migration
015 explicitly grants its role access to the shared authentication tables.

## Verification

Run `python3 tests/pm-postgres-identities.test.py --corp-worker /path/to/corp-worker`
from the authoritative Portmason directory. This creates a fresh PostgreSQL 18
container with no network or published ports, uses temporary storage, and removes
it after testing. No configured database credentials or existing database are
used. The optional application path enables fresh, shared, and recovered-baseline
checks using the actual SQL history. Python 3.9+ and Docker are needed for tests;
the planner itself needs Python 3.9+ and the existing PostgreSQL psql bridge.
