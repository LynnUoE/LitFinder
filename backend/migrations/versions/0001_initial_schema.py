"""initial schema: users, saved papers, collections, search history and agent runs

Revision ID: 0001
Revises:
Create Date: 2026-12-03 06:33:34.439527

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = '0001'
down_revision: Union[str, Sequence[str], None] = None
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

# The column types of backend/models.py at this revision
PK = sa.BigInteger().with_variant(sa.Integer(), 'sqlite')
JSON_TYPE = postgresql.JSONB(astext_type=sa.Text()).with_variant(sa.JSON(), 'sqlite')
TZ = sa.DateTime(timezone=True)


def created(name: str) -> sa.Column:
    # now() on PostgreSQL, CURRENT_TIMESTAMP on SQLite
    return sa.Column(name, TZ, server_default=sa.func.now(), nullable=False)


def upgrade() -> None:
    """Upgrade schema."""
    op.create_table('users',
    sa.Column('id', PK, nullable=False),
    sa.Column('provider', sa.String(length=16), nullable=False),
    sa.Column('provider_subject', sa.String(length=255), nullable=False),
    sa.Column('login', sa.String(length=255), nullable=True),
    sa.Column('display_name', sa.String(length=200), nullable=False),
    sa.Column('avatar_url', sa.String(length=500), nullable=True),
    created('created_at'),
    created('last_login_at'),
    sa.CheckConstraint("provider IN ('github','google')", name=op.f('ck_users_provider')),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_users')),
    sa.UniqueConstraint('provider', 'provider_subject', name=op.f('uq_users_provider_provider_subject')),
    # SQLite: never give a deleted user's id (which a session cookie may still name) to a new user
    sqlite_autoincrement=True,
    )
    op.create_table('collections',
    sa.Column('id', PK, nullable=False),
    sa.Column('user_id', PK, nullable=False),
    sa.Column('name', sa.String(length=100), nullable=False),
    created('created_at'),
    sa.ForeignKeyConstraint(['user_id'], ['users.id'], name=op.f('fk_collections_user_id_users'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_collections')),
    sa.UniqueConstraint('id', 'user_id', name=op.f('uq_collections_id_user_id')),
    sa.UniqueConstraint('user_id', 'name', name=op.f('uq_collections_user_id_name'))
    )
    op.create_table('saved_papers',
    sa.Column('id', PK, nullable=False),
    sa.Column('user_id', PK, nullable=False),
    sa.Column('paper_id', sa.String(length=255), nullable=False),
    sa.Column('snapshot', JSON_TYPE, nullable=False),
    created('saved_at'),
    sa.ForeignKeyConstraint(['user_id'], ['users.id'], name=op.f('fk_saved_papers_user_id_users'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_saved_papers')),
    sa.UniqueConstraint('id', 'user_id', name=op.f('uq_saved_papers_id_user_id')),
    sa.UniqueConstraint('user_id', 'paper_id', name=op.f('uq_saved_papers_user_id_paper_id'))
    )
    op.create_index('ix_saved_papers_user_id_saved_at', 'saved_papers', ['user_id', 'saved_at'], unique=False)
    op.create_table('search_history',
    sa.Column('id', PK, nullable=False),
    sa.Column('user_id', PK, nullable=False),
    sa.Column('mode', sa.String(length=8), nullable=False),
    sa.Column('query', sa.Text(), nullable=False),
    sa.Column('filters', JSON_TYPE, nullable=False),
    sa.Column('result_count', sa.Integer(), nullable=False),
    created('created_at'),
    sa.CheckConstraint("mode IN ('search','agent')", name=op.f('ck_search_history_mode')),
    sa.ForeignKeyConstraint(['user_id'], ['users.id'], name=op.f('fk_search_history_user_id_users'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_search_history'))
    )
    op.create_index('ix_search_history_user_id_id', 'search_history', ['user_id', 'id'], unique=False)
    op.create_table('agent_runs',
    sa.Column('id', PK, nullable=False),
    sa.Column('search_id', PK, nullable=False),
    sa.Column('model', sa.String(length=100), nullable=False),
    sa.Column('steps', sa.Integer(), nullable=False),
    sa.Column('llm_calls', sa.Integer(), nullable=False),
    sa.Column('prompt_tokens', sa.Integer(), nullable=False),
    sa.Column('completion_tokens', sa.Integer(), nullable=False),
    sa.Column('tool_calls', sa.Integer(), nullable=False),
    sa.Column('processing_time', sa.Double(), nullable=False),
    sa.Column('result', JSON_TYPE, nullable=False),
    created('created_at'),
    sa.ForeignKeyConstraint(['search_id'], ['search_history.id'], name=op.f('fk_agent_runs_search_id_search_history'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_agent_runs')),
    sa.UniqueConstraint('search_id', name=op.f('uq_agent_runs_search_id'))
    )
    # Both foreign keys include user_id, so a collection can hold only its owner's saved papers
    op.create_table('collection_papers',
    sa.Column('collection_id', PK, nullable=False),
    sa.Column('saved_paper_id', PK, nullable=False),
    sa.Column('user_id', PK, nullable=False),
    created('added_at'),
    sa.ForeignKeyConstraint(['collection_id', 'user_id'], ['collections.id', 'collections.user_id'], name=op.f('fk_collection_papers_collection_id_collections'), ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['saved_paper_id', 'user_id'], ['saved_papers.id', 'saved_papers.user_id'], name=op.f('fk_collection_papers_saved_paper_id_saved_papers'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('collection_id', 'saved_paper_id', name=op.f('pk_collection_papers'))
    )
    op.create_index('ix_collection_papers_saved_paper_id', 'collection_papers', ['saved_paper_id', 'user_id'], unique=False)


def downgrade() -> None:
    """Downgrade schema: drop the tables in the reverse order."""
    op.drop_index('ix_collection_papers_saved_paper_id', table_name='collection_papers')
    op.drop_table('collection_papers')
    op.drop_table('agent_runs')
    op.drop_index('ix_search_history_user_id_id', table_name='search_history')
    op.drop_table('search_history')
    op.drop_index('ix_saved_papers_user_id_saved_at', table_name='saved_papers')
    op.drop_table('saved_papers')
    op.drop_table('collections')
    op.drop_table('users')
