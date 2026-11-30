"""Archive newly committed studio agent records without executing them again."""
import json


def archive_pending(store, dsn):
    import psycopg
    from psycopg.types.json import Jsonb

    with store.db() as local:
        pending = local.execute("""
            SELECT q.source_run_id, r.data FROM legacy_run_outbox q
            JOIN agent_runs r ON r.id=q.source_run_id ORDER BY q.rowid LIMIT 32
        """).fetchall()
    if not pending:
        return 0
    with psycopg.connect(dsn, connect_timeout=3, options="-c statement_timeout=10000") as archive:
        # The control worker initializes the schema before invoking this batch.
        archive.execute("""
            CREATE TABLE IF NOT EXISTS studio_agent_control.legacy_execution(
                source_run_id text PRIMARY KEY,
                record jsonb NOT NULL,
                archived_at timestamptz NOT NULL DEFAULT now()
            )
        """)
        with archive.cursor() as cursor:
            cursor.executemany("""
                INSERT INTO studio_agent_control.legacy_execution(source_run_id,record)
                VALUES(%s,%s) ON CONFLICT(source_run_id) DO NOTHING
            """, [(row[0], Jsonb(json.loads(row[1]))) for row in pending])
    with store.db(True) as local:
        local.executemany("DELETE FROM legacy_run_outbox WHERE source_run_id=?", [(row[0],) for row in pending])
    return len(pending)
