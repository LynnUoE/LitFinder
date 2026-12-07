"""
The database layer: URLs, the models and their constraints, the migrations and the health check.

The `database` fixture is a new SQLite file per test, or the PostgreSQL database named by
TEST_DATABASE_URL (as in CI), emptied first.
"""
import importlib
import logging
import os
import sys
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from alembic import command
from alembic.autogenerate import compare_metadata
from alembic.config import Config as AlembicConfig
from alembic.runtime.migration import MigrationContext
from sqlalchemy import delete, func, inspect, select, text
from sqlalchemy.exc import IntegrityError

import api_server
from conftest import assert_disposable
from database import BACKEND_DIR, Database, iso, normalize_url
from health import DatabaseCheck
from models import AgentRun, Base, Collection, CollectionPaper, SavedPaper, SearchHistory, User

TABLES = {"users", "saved_papers", "collections", "collection_papers", "search_history", "agent_runs"}


# -- URLs ---------------------------------------------------------------------

@pytest.mark.parametrize("url, expected", [
    ("postgres://u:p@db:5432/litfinder", "postgresql+psycopg://u:p@db:5432/litfinder"),
    ("postgresql://u:p@db/litfinder", "postgresql+psycopg://u:p@db/litfinder"),
    ("postgresql+psycopg://u:p@db/litfinder", "postgresql+psycopg://u:p@db/litfinder"),
    ("  postgresql://u:p%40ss@db/litfinder\n", "postgresql+psycopg://u:p%40ss@db/litfinder"),
    ("sqlite+pysqlite:////tmp/test.db", "sqlite+pysqlite:////tmp/test.db"),
    ("POSTGRES://u:p@db/litfinder", "postgresql+psycopg://u:p@db/litfinder"),
])
def test_normalize_url_selects_psycopg(url, expected):
    assert normalize_url(url) == expected


@pytest.mark.parametrize("url", ["not a url with secret-password", "postgresql://u:secret-password@db:notaport/x"])
def test_a_malformed_url_is_refused_without_quoting_it(url):
    with pytest.raises(ValueError, match="not a valid database URL") as error:
        normalize_url(url)
    assert "secret-password" not in str(error.value) and error.value.__suppress_context__


def test_only_postgresql_and_sqlite_are_supported():
    with pytest.raises(ValueError, match="must be a PostgreSQL URL"):
        normalize_url("mysql://u:p@db/litfinder")


def test_another_postgresql_driver_is_refused_without_quoting_the_url():
    with pytest.raises(ValueError, match="must use the psycopg driver") as error:
        normalize_url("postgresql+psycopg2://u:secret-password@db/litfinder")
    assert "secret-password" not in str(error.value)


def test_creating_a_database_does_not_connect():
    db = Database("postgresql://u:p@127.0.0.1:9/litfinder")  # Nothing listens on port 9
    assert db.engine.dialect.driver == "psycopg" and db.engine.pool.checkedout() == 0


def test_redact_masks_the_url_and_password():
    db = Database("postgres://litfinder:s3cr%40t-pw@db:5432/litfinder")
    message = db.redact("failed: postgresql+psycopg://litfinder:s3cr%40t-pw@db:5432/litfinder; pw s3cr@t-pw")
    assert "s3cr" not in message
    assert "postgresql+psycopg://litfinder:***@db:5432/litfinder" in message


def test_redact_keeps_names_that_equal_the_password():
    db = Database("postgresql://litfinder:litfinder@litfinder-smoke-db:5432/litfinder")
    message = db.redact('connection to server at "litfinder-smoke-db" failed: password authentication '
                        'failed for user "litfinder" (postgresql+psycopg://litfinder:litfinder@db/x)')
    assert '"litfinder-smoke-db"' in message and 'user "litfinder"' in message
    assert "litfinder:litfinder@" not in message and "litfinder:***@db/x" in message


@pytest.mark.parametrize("url", [
    "sqlite+pysqlite:////tmp/x/test.db", "sqlite:///litfinder_test.db",
    "postgresql://u:p@localhost:5432/litfinder_test",
])
def test_assert_disposable_allows_test_databases(url):
    assert_disposable(url)


@pytest.mark.parametrize("url", [
    "postgresql://u:p@localhost:5432/litfinder", "postgresql://u:p@localhost:5432/postgres",
    "postgresql://u:p@localhost:5432/test_litfinder", "sqlite:////home/me/litfinder.db",
    "sqlite://", "sqlite:///:memory:",  # In memory, each thread would get its own empty database
])
def test_assert_disposable_refuses_other_databases(url):
    with pytest.raises(RuntimeError, match="Refusing"):
        assert_disposable(url)


# -- times --------------------------------------------------------------------

def test_iso_treats_naive_times_as_utc():
    assert iso(datetime(2026, 1, 2, 3, 4, 5, 678)) == "2026-01-02T03:04:05+00:00"
    plus_two = timezone(timedelta(hours=2))
    assert iso(datetime(2026, 1, 2, 5, 4, 5, tzinfo=plus_two)) == "2026-01-02T03:04:05+00:00"


# -- models -------------------------------------------------------------------

def add_user(session, subject="1", provider="github") -> User:
    user = User(provider=provider, provider_subject=subject, login=f"user{subject}", display_name=f"User {subject}",
                avatar_url="https://avatars.githubusercontent.com/u/1")
    session.add(user)
    session.flush()
    return user


def add_library(session, user: User):
    """A saved paper in a collection, and an agent search with its run"""
    paper = SavedPaper(user_id=user.id, paper_id="https://openalex.org/W1",
                       snapshot={"id": "https://openalex.org/W1", "title": "Graph networks", "authors": ["A"]})
    collection = Collection(user_id=user.id, name="Reading list")
    search = SearchHistory(user_id=user.id, mode="agent", query="graph neural networks",
                           filters={"from_year": 2020}, result_count=3)
    session.add_all([paper, collection, search])
    session.flush()
    session.add(CollectionPaper(collection_id=collection.id, saved_paper_id=paper.id, user_id=user.id))
    session.add(AgentRun(search_id=search.id, model="gpt-4o-mini", steps=3, llm_calls=3, prompt_tokens=900,
                         completion_tokens=120, tool_calls=4, processing_time=7.5,
                         result={"status": "success", "results": [], "response_time": 7.6}))
    session.flush()
    return paper, collection, search


def count(session, model) -> int:
    return session.scalar(select(func.count()).select_from(model))


def test_every_model_round_trips(database):
    with database.session() as session:
        user = add_user(session)
        add_library(session, user)
        session.add(SearchHistory(user_id=user.id, mode="search", query="transformers", result_count=0))
    with database.session() as session:
        user = session.scalars(select(User)).one()
        assert (user.provider, user.provider_subject, user.login) == ("github", "1", "user1")
        assert iso(user.created_at).endswith("+00:00") and user.last_login_at is not None
        paper = session.scalars(select(SavedPaper)).one()
        assert paper.snapshot["authors"] == ["A"] and paper.user_id == user.id
        assert session.scalars(select(Collection)).one().name == "Reading list"
        membership = session.scalars(select(CollectionPaper)).one()
        assert membership.saved_paper_id == paper.id and membership.added_at is not None
        searches = session.scalars(select(SearchHistory).order_by(SearchHistory.id)).all()
        assert [(s.mode, s.filters) for s in searches] == [("agent", {"from_year": 2020}), ("search", {})]
        run = session.scalars(select(AgentRun)).one()
        assert run.search_id == searches[0].id and run.processing_time == 7.5
        assert run.result["response_time"] == 7.6


def test_deleting_a_user_deletes_everything_of_theirs(database):
    with database.session() as session:
        alice, bob = add_user(session, "1"), add_user(session, "2")
        add_library(session, alice)
        add_library(session, bob)
        alice_id = alice.id
    with database.session() as session:
        session.execute(delete(User).where(User.id == alice_id))
    with database.session() as session:
        for model in (User, SavedPaper, Collection, CollectionPaper, SearchHistory, AgentRun):
            assert count(session, model) == 1, model.__tablename__  # Bob's rows are untouched


def test_unsaving_a_paper_leaves_its_collections(database):
    with database.session() as session:
        user = add_user(session)
        paper, collection, _ = add_library(session, user)
        session.delete(paper)
    with database.session() as session:
        assert count(session, CollectionPaper) == 0 and count(session, Collection) == 1


def test_a_collection_cannot_hold_another_users_paper(database):
    with database.session() as session:
        alice, bob = add_user(session, "1"), add_user(session, "2")
        alice_paper, _, _ = add_library(session, alice)
        _, bob_collection, _ = add_library(session, bob)
    for owner in (alice, bob):  # Whichever owner the row claims, one of its foreign keys fails
        with pytest.raises(IntegrityError):
            with database.session() as session:
                session.add(CollectionPaper(collection_id=bob_collection.id, saved_paper_id=alice_paper.id,
                                            user_id=owner.id))


@pytest.mark.parametrize("make_duplicate", [
    lambda user, paper, collection, search: User(provider="github", provider_subject="1", display_name="Again"),
    lambda user, paper, collection, search: SavedPaper(user_id=user.id, paper_id=paper.paper_id, snapshot={}),
    lambda user, paper, collection, search: Collection(user_id=user.id, name=collection.name),
    lambda user, paper, collection, search: AgentRun(search_id=search.id, model="m", steps=1, llm_calls=1,
                                                     prompt_tokens=1, completion_tokens=1, tool_calls=0,
                                                     processing_time=1.0, result={}),
], ids=["user identity", "saved paper", "collection name", "agent run per search"])
def test_unique_constraints(database, make_duplicate):
    with database.session() as session:
        user = add_user(session)
        rows = (user, *add_library(session, user))
    with pytest.raises(IntegrityError):
        with database.session() as session:
            session.add(make_duplicate(*rows))


def test_the_same_identity_on_another_provider_is_another_user(database):
    with database.session() as session:
        add_user(session, "1", "github")
        add_user(session, "1", "google")
        assert count(session, User) == 2


@pytest.mark.parametrize("make_row", [
    lambda user_id: User(provider="gitlab", provider_subject="1", display_name="X"),
    lambda user_id: SearchHistory(user_id=user_id, mode="pipeline", query="q", result_count=0),
], ids=["provider", "history mode"])
def test_check_constraints(database, make_row):
    with database.session() as session:
        user_id = add_user(session).id
    with pytest.raises(IntegrityError):
        with database.session() as session:
            session.add(make_row(user_id))


def test_connections_are_configured(database):
    with database.engine.connect() as connection:
        if database.engine.dialect.name == "sqlite":
            assert connection.execute(text("PRAGMA foreign_keys")).scalar() == 1
        else:
            assert connection.execute(text("SHOW statement_timeout")).scalar() == "5s"
    database.ping()


# -- migrations ---------------------------------------------------------------

def test_migrations_upgrade_and_downgrade(tmp_path):
    db = Database(f"sqlite+pysqlite:///{tmp_path / 'migrations_test.db'}")
    assert db.upgrade_schema() == "0001"
    with db.engine.connect() as connection:
        assert TABLES <= set(inspect(connection).get_table_names())
        assert connection.execute(text("SELECT version_num FROM alembic_version")).scalar() == "0001"
        # The migrations create what the models describe (CI runs `alembic check` on PostgreSQL too)
        assert compare_metadata(MigrationContext.configure(connection), Base.metadata) == []
        # Alembic doesn't compare this one: SQLite must never reuse a deleted user's id
        users_sql = connection.execute(text("SELECT sql FROM sqlite_master WHERE name = 'users'")).scalar()
        assert "AUTOINCREMENT" in users_sql
    assert db.upgrade_schema() == "0001"  # Nothing left to apply

    config = AlembicConfig(os.path.join(BACKEND_DIR, "alembic.ini"))
    with db.engine.begin() as connection:
        config.attributes["connection"] = connection
        command.downgrade(config, "base")
    with db.engine.connect() as connection:
        assert not TABLES & set(inspect(connection).get_table_names())
    db.engine.dispose()


def test_the_app_migrates_its_database_at_startup(monkeypatch, tmp_path):
    db = Database(f"sqlite+pysqlite:///{tmp_path / 'startup_test.db'}")
    monkeypatch.setattr(api_server, "db", db)
    monkeypatch.setattr(api_server, "literature_searcher", SimpleNamespace(reranker=None, ranker=None))
    assert api_server.initialize_app() is True
    with db.engine.connect() as connection:
        assert TABLES <= set(inspect(connection).get_table_names())
    db.engine.dispose()


def test_the_app_does_not_start_without_its_database_or_log_the_password(monkeypatch, caplog):
    db = Database("postgresql://litfinder:hunter2-secret@127.0.0.1:9/litfinder")  # Nothing listens on port 9
    monkeypatch.setattr(api_server, "db", db)
    monkeypatch.setattr(api_server, "literature_searcher", SimpleNamespace(reranker=None, ranker=None))
    with caplog.at_level(logging.ERROR, logger="api_server"):
        assert api_server.initialize_app() is False
    assert "Error initializing application" in caplog.text and "hunter2-secret" not in caplog.text
    db.engine.dispose()


def test_wsgi_exits_so_that_gunicorn_stops_when_startup_fails(monkeypatch):
    monkeypatch.setattr(api_server, "initialize_app", lambda: False)
    monkeypatch.delitem(sys.modules, "wsgi", raising=False)
    with pytest.raises(SystemExit) as exit_:
        importlib.import_module("wsgi")
    # gunicorn's APP_LOAD_ERROR: the master stops (and Docker restarts the container) instead of
    # booting a new worker that fails the same way, forever
    assert exit_.value.code == 4


# -- health check -------------------------------------------------------------

class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


def test_database_check_is_ok_and_cached(database):
    pings = []

    def ping():
        pings.append(1)
        database.ping()

    clock = Clock()
    check = DatabaseCheck(ping, interval=10, clock=clock)
    assert check.status()["status"] == "ok"
    clock.now += 9
    assert check.status()["status"] == "ok" and len(pings) == 1
    clock.now += 1
    check.status()
    assert len(pings) == 2


def test_database_check_error_is_generic_and_the_log_is_redacted(caplog):
    db = Database("postgresql://litfinder:hunter2-secret@db.internal:5432/litfinder")

    def ping():
        raise OSError(f"could not connect to {db.url.render_as_string(hide_password=False)}")

    with caplog.at_level(logging.ERROR, logger="health"):
        result = DatabaseCheck(ping, redact=db.redact).status()
    assert result["status"] == "error" and result["message"] == "The database is unreachable"
    assert "db.internal" not in str(result) and "checked_at" in result
    assert "db.internal" in caplog.text and "hunter2-secret" not in caplog.text


def test_database_check_reports_an_unreachable_server():
    db = Database("postgresql://u:p@127.0.0.1:9/litfinder")  # Connection refused at once
    assert DatabaseCheck(db.ping).status()["status"] == "error"
    db.engine.dispose()
