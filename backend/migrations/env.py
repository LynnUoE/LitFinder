"""
Alembic environment for LitFinder's database.

The app passes its own connection in (Database.upgrade_schema). From the command line, the
database comes from DATABASE_URL, in the environment or in backend/.env:

    DATABASE_URL=postgresql://... alembic -c backend/alembic.ini upgrade head
"""
import logging
import os

from alembic import context
from dotenv import load_dotenv
from sqlalchemy import create_engine, pool, text

import models
from database import normalize_url

# Concurrent upgrades, e.g. from several app processes starting at once, take turns on this
# PostgreSQL advisory lock
MIGRATION_LOCK_ID = 4237001

config = context.config
target_metadata = models.Base.metadata


def run_migrations(connection) -> None:
    context.configure(connection=connection, target_metadata=target_metadata,
                      render_as_batch=connection.dialect.name == "sqlite")
    with context.begin_transaction():
        if connection.dialect.name == "postgresql":
            # The app's 5 s statement timeout is too short for DDL on a large table
            connection.execute(text("SET LOCAL statement_timeout = 0"))
            connection.execute(text("SELECT pg_advisory_xact_lock(:id)"), {"id": MIGRATION_LOCK_ID})
        context.run_migrations()


def run_migrations_online() -> None:
    connection = config.attributes.get("connection")
    if connection is not None:
        run_migrations(connection)
        return
    # From the command line: report each migration as it runs (the app keeps its own logging)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s [%(name)s] %(message)s")
    load_dotenv(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".env"),
                override=False)
    url = os.environ.get("DATABASE_URL")
    if not url:
        raise SystemExit("Set DATABASE_URL to run migrations")
    engine = create_engine(normalize_url(url), poolclass=pool.NullPool)
    try:
        with engine.connect() as connection:
            run_migrations(connection)
    finally:
        engine.dispose()


if context.is_offline_mode():
    raise SystemExit("offline migrations are not supported")
run_migrations_online()
