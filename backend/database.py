"""
The app's PostgreSQL database, which is optional: without DATABASE_URL the app keeps no data.

Database wraps a SQLAlchemy engine. Creating one never connects; session() opens a transaction,
ping() backs the health check, and upgrade_schema() runs the Alembic migrations in migrations/,
which initialize_app() does at startup. The tests use SQLite files (tests/conftest.py), so SQLite
connections get foreign keys turned on.

A database URL carries a password, so error messages never quote one (see redact()), and a failed
query is logged without its SQL and parameters, which hold users' data (see describe_error()).
"""
import os
from datetime import datetime, timezone
from typing import Optional
from urllib.parse import quote

from alembic import command
from alembic.config import Config as AlembicConfig
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, event, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import ArgumentError
from sqlalchemy.orm import sessionmaker

BACKEND_DIR = os.path.dirname(os.path.abspath(__file__))
URL_EXAMPLE = "postgresql://user:password@host:5432/name"


def normalize_url(url: str) -> str:
    """
    Check a database URL and select the psycopg (version 3) driver for PostgreSQL: postgres://
    and postgresql:// become postgresql+psycopg://. Raises ValueError, without quoting the URL,
    when it isn't a PostgreSQL or SQLite URL, or names another PostgreSQL driver.
    """
    url = url.strip()
    scheme, separator, rest = url.partition("://")
    if separator:
        scheme = scheme.lower()
        if scheme in ("postgres", "postgresql"):
            scheme = "postgresql+psycopg"
        url = scheme + separator + rest
    try:
        parsed = make_url(url)
    except (ArgumentError, ValueError):
        # The parser's message can quote the URL, password included
        raise ValueError(f"DATABASE_URL is not a valid database URL; expected {URL_EXAMPLE}") from None
    backend = parsed.get_backend_name()
    if backend not in ("postgresql", "sqlite"):
        raise ValueError(f"DATABASE_URL must be a PostgreSQL URL such as {URL_EXAMPLE} (got {backend})")
    if backend == "postgresql" and parsed.get_driver_name() != "psycopg":
        # psycopg (version 3) is the only PostgreSQL driver installed
        raise ValueError("DATABASE_URL must use the psycopg driver: postgresql:// or postgresql+psycopg://")
    return url


def iso(value: datetime) -> str:
    """A time as ISO 8601 in UTC, e.g. 2026-01-02T03:04:05+00:00. Naive values (SQLite) are UTC."""
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat(timespec="seconds")


def describe_error(db: Optional["Database"], what: str, e: Exception) -> str:
    """
    `what` and a database error in one line for the log: the error's type and the driver's first
    line of text, not the SQL or its parameters (which hold users' data, such as a provider's
    account id or a name), with the database password masked.
    """
    try:
        detail = str(getattr(e, "orig", None) or e).strip().splitlines()
        message = f"{what}: {type(e).__name__}" + (f": {detail[0][:300]}" if detail else "")
        return db.redact(message) if db is not None else message
    except Exception:
        return f"{what}: {type(e).__name__}"


def _enable_sqlite_foreign_keys(dbapi_connection, _record) -> None:
    # SQLite ignores foreign keys (and so ON DELETE CASCADE) unless each connection asks for them
    cursor = dbapi_connection.cursor()
    cursor.execute("PRAGMA foreign_keys=ON")
    cursor.close()


class Database:
    """A database at `url` (see normalize_url). Nothing connects until it is first used."""

    def __init__(self, url: str):
        self.url = make_url(normalize_url(url))
        if self.url.get_backend_name() == "sqlite":
            # The agent stream's worker thread uses connections the request thread opened
            self.engine = create_engine(self.url, connect_args={"check_same_thread": False})
            event.listen(self.engine, "connect", _enable_sqlite_foreign_keys)
        else:
            self.engine = create_engine(
                self.url, pool_size=5, max_overflow=10,
                pool_pre_ping=True,   # Replace connections the server closed (e.g. after a restart)
                pool_recycle=1800,
                # Fail fast when the server is down (the health check has 5 s in all), and stop any
                # query that runs longer than 5 s; migrations lift that limit for themselves
                connect_args={"connect_timeout": 2, "options": "-c statement_timeout=5000"})
        self._sessions = sessionmaker(self.engine, expire_on_commit=False)

    def session(self):
        """
        A session in a transaction, which commits when the block ends and rolls back if it raises:

            with db.session() as session:
                session.add(row)
        """
        return self._sessions.begin()

    def ping(self) -> None:
        """Raise if the database can't run a query."""
        with self.engine.connect() as connection:
            connection.execute(text("SELECT 1"))

    def upgrade_schema(self) -> str:
        """Apply the migrations that haven't run yet; returns the schema's revision."""
        config = AlembicConfig(os.path.join(BACKEND_DIR, "alembic.ini"))
        with self.engine.begin() as connection:
            # Passing the connection (not the URL) keeps the password out of Alembic's config,
            # whose %-interpolation would also break on a percent-encoded password
            config.attributes["connection"] = connection
            command.upgrade(config, "head")
        return ScriptDirectory.from_config(config).get_current_head()

    def redact(self, message: str) -> str:
        """`message` with this database's URL and password masked, for logs and errors."""
        message = message.replace(self.url.render_as_string(hide_password=False),
                                  self.url.render_as_string(hide_password=True))
        password = str(self.url.password or "")
        # A password that is also the user or database name (e.g. a local litfinder:litfinder) is
        # masked only where it is a password, or every name in the message would be masked too
        anywhere = password not in (self.url.username, self.url.database)
        for secret in (password, quote(password, safe="")):
            if secret:
                message = message.replace(f":{secret}@", ":***@")
                if anywhere:
                    message = message.replace(secret, "***")
        return message
