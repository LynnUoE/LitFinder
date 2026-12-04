"""
The database tables, as SQLAlchemy 2 declarative models.

Every row belongs to a user, and deleting a user deletes everything of theirs (ON DELETE CASCADE).
The migrations in migrations/versions create these tables; a change here needs a new revision
(see the README's Database section).

Conventions:
- Constraints and indexes have fixed names (NAMING_CONVENTION), so migrations can refer to them.
- CHECK constraints are written the same way here and in the migrations, because Alembic's
  autogenerate doesn't compare them.
- Column types are PostgreSQL's, with SQLite variants for the tests: SQLite numbers rows only in
  an INTEGER PRIMARY KEY, and has JSON rather than JSONB.
- Times are timezone-aware UTC; database.iso() formats them (SQLite returns them naive).
"""
from datetime import datetime, timezone
from typing import Any, Dict, Optional

from sqlalchemy import (BigInteger, CheckConstraint, DateTime, Double, ForeignKey, ForeignKeyConstraint, Index,
                        Integer, JSON, MetaData, String, Text, UniqueConstraint, func)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

NAMING_CONVENTION = {
    "ix": "ix_%(column_0_label)s",
    "uq": "uq_%(table_name)s_%(column_0_N_name)s",
    "ck": "ck_%(table_name)s_%(constraint_name)s",
    "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s",
    "pk": "pk_%(table_name)s",
}

# Row ids and the columns that refer to them
PK = BigInteger().with_variant(Integer(), "sqlite")
JSONType = JSONB().with_variant(JSON(), "sqlite")
TZ = DateTime(timezone=True)


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def created_column():
    """A NOT NULL timestamp that defaults to now, in Python and in the database."""
    return mapped_column(TZ, default=utcnow, server_default=func.now())


class Base(DeclarativeBase):
    metadata = MetaData(naming_convention=NAMING_CONVENTION)


class User(Base):
    """One row per sign-in identity: a GitHub account and a Google account are separate users."""
    __tablename__ = "users"
    __table_args__ = (
        CheckConstraint("provider IN ('github','google')", name="provider"),
        UniqueConstraint("provider", "provider_subject"),
        # Never give a deleted user's id to a new user, a second safeguard for sessions (which also
        # check the account's identity: auth.account_row). SQLite reuses the highest id unless asked
        # not to; PostgreSQL's sequences don't, though restoring a backup sets them back.
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(PK, primary_key=True)
    provider: Mapped[str] = mapped_column(String(16))
    # GitHub's numeric user id as text, or Google's "sub"
    provider_subject: Mapped[str] = mapped_column(String(255))
    # GitHub username, refreshed at each sign-in; NULL for Google
    login: Mapped[Optional[str]] = mapped_column(String(255))
    display_name: Mapped[str] = mapped_column(String(200))
    avatar_url: Mapped[Optional[str]] = mapped_column(String(500))
    created_at: Mapped[datetime] = created_column()
    last_login_at: Mapped[datetime] = created_column()


class SavedPaper(Base):
    """A bookmarked paper, with a copy of its details so lists render without OpenAlex lookups."""
    __tablename__ = "saved_papers"
    __table_args__ = (
        UniqueConstraint("user_id", "paper_id"),
        UniqueConstraint("id", "user_id"),  # Target of collection_papers' composite foreign key
        Index("ix_saved_papers_user_id_saved_at", "user_id", "saved_at"),
    )

    id: Mapped[int] = mapped_column(PK, primary_key=True)
    user_id: Mapped[int] = mapped_column(PK, ForeignKey("users.id", ondelete="CASCADE"))
    # The API's paper id: an OpenAlex work id or a DOI URL
    paper_id: Mapped[str] = mapped_column(String(255))
    snapshot: Mapped[Dict[str, Any]] = mapped_column(JSONType)
    saved_at: Mapped[datetime] = created_column()


class Collection(Base):
    """A named list of a user's saved papers."""
    __tablename__ = "collections"
    __table_args__ = (
        UniqueConstraint("user_id", "name"),
        UniqueConstraint("id", "user_id"),  # Target of collection_papers' composite foreign key
    )

    id: Mapped[int] = mapped_column(PK, primary_key=True)
    user_id: Mapped[int] = mapped_column(PK, ForeignKey("users.id", ondelete="CASCADE"))
    name: Mapped[str] = mapped_column(String(100))
    created_at: Mapped[datetime] = created_column()


class CollectionPaper(Base):
    """
    A saved paper in a collection. Both foreign keys include user_id, so the database itself
    refuses to put a paper in a collection of another user. Unsaving a paper removes it from
    every collection; deleting a collection unsaves nothing.
    """
    __tablename__ = "collection_papers"
    __table_args__ = (
        ForeignKeyConstraint(["collection_id", "user_id"], ["collections.id", "collections.user_id"],
                             ondelete="CASCADE"),
        ForeignKeyConstraint(["saved_paper_id", "user_id"], ["saved_papers.id", "saved_papers.user_id"],
                             ondelete="CASCADE"),
        Index("ix_collection_papers_saved_paper_id", "saved_paper_id", "user_id"),
    )

    collection_id: Mapped[int] = mapped_column(PK, primary_key=True)
    saved_paper_id: Mapped[int] = mapped_column(PK, primary_key=True)
    user_id: Mapped[int] = mapped_column(PK)
    added_at: Mapped[datetime] = created_column()


class SearchHistory(Base):
    """A search a signed-in user ran."""
    __tablename__ = "search_history"
    __table_args__ = (
        CheckConstraint("mode IN ('search','agent')", name="mode"),
        Index("ix_search_history_user_id_id", "user_id", "id"),  # Newest first, page by id
    )

    id: Mapped[int] = mapped_column(PK, primary_key=True)
    user_id: Mapped[int] = mapped_column(PK, ForeignKey("users.id", ondelete="CASCADE"))
    mode: Mapped[str] = mapped_column(String(8))
    query: Mapped[str] = mapped_column(Text)
    filters: Mapped[Dict[str, Any]] = mapped_column(JSONType, default=dict)
    result_count: Mapped[int] = mapped_column(Integer)
    created_at: Mapped[datetime] = created_column()


class AgentRun(Base):
    """
    The answer of a successful agent search by a signed-in user. It hangs off the history entry,
    so deleting the entry (or the user) deletes it too.
    """
    __tablename__ = "agent_runs"

    id: Mapped[int] = mapped_column(PK, primary_key=True)
    search_id: Mapped[int] = mapped_column(PK, ForeignKey("search_history.id", ondelete="CASCADE"), unique=True)
    model: Mapped[str] = mapped_column(String(100))
    steps: Mapped[int] = mapped_column(Integer)
    llm_calls: Mapped[int] = mapped_column(Integer)
    prompt_tokens: Mapped[int] = mapped_column(Integer)
    completion_tokens: Mapped[int] = mapped_column(Integer)
    tool_calls: Mapped[int] = mapped_column(Integer)
    processing_time: Mapped[float] = mapped_column(Double)  # Seconds
    # The success body as streamed, with response_time and without run_id
    result: Mapped[Dict[str, Any]] = mapped_column(JSONType)
    created_at: Mapped[datetime] = created_column()
