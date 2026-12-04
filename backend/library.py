"""
A signed-in user's library: saved papers, collections, search history and saved agent answers.

Every endpoint here needs a signed-in user (auth.login_required: 503 when accounts are off, 401
when nobody is signed in, and the CSRF check on writes) and only ever touches that user's rows,
so another user's id is a 404, never a 403. The endpoints spend no API credit, so they have no
usage limit; the per-account caps below and the app's 2 MB body limit bound what one account
can store.

Every write, deletes included, first locks the user's row (lock_user), so one user's writes run
one at a time, whichever tab or device they come from.

The search endpoints add to the history from here: record_search (POST /api/search, in the
request) and record_agent_run (the agent stream's worker thread). Both write only into the account
the session was made for (auth.account_row) and are best-effort: a failure is logged and never
changes the search's answer.

Like auth.py, this module never imports api_server.
"""
import json
import logging
import math
import re
import unicodedata
from datetime import datetime, timezone
from typing import Any, Dict, Iterable, List, Optional, Tuple

from flask import Blueprint, jsonify, request
from sqlalchemy import delete, func, select
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

import auth
from database import Database, describe_error, iso
from models import AgentRun, Collection, CollectionPaper, SavedPaper, SearchHistory, User, utcnow

MAX_SAVED_PAPERS = 2000  # Per account
MAX_COLLECTIONS = 100  # Per account
IMPORT_BATCH_MAX = 100  # Papers per POST /api/saved/import
MAX_QUERY_CHARS = 1000  # Of a query kept in the history
HISTORY_PAGE = 50  # Default entries per GET /api/history
HISTORY_PAGE_MAX = 100
MAX_COLLECTION_NAME = 100
MAX_PUBLICATION_TYPES = 5  # Kept in a history entry's filters, each of at most 50 characters
MAX_PUBLICATION_TYPE_CHARS = 50
MAX_ID = 2 ** 63 - 1  # Largest row id (BIGINT); a larger one in a URL is simply not found

# The saved-paper snapshot: the fields kept, and the longest text each may have (longer is cut)
SNAPSHOT_TEXT = {"title": 2000, "publication_date": 32, "journal": 500, "abstract": 20000, "type": 50}
SNAPSHOT_LINKS = {"doi": 1000, "url": 1000}  # Kept only when they are http(s) URLs
MAX_AUTHORS = 100
MAX_AUTHOR_CHARS = 300
MAX_PAPER_ID_CHARS = 255
MAX_CITATIONS = 10 ** 9  # Of a snapshot or a history entry's min_citations; far above any real paper's
MAX_YEAR = 9999  # Of a history entry's from_year and to_year
# An imported saved_at before this is not a real save time (and a year-1 time can read back as BC,
# which psycopg can't load, on a PostgreSQL server whose time zone is west of UTC)
EARLIEST_SAVED_AT = datetime(1970, 1, 1, tzinfo=timezone.utc)

logger = logging.getLogger("library")


# -- values to store -------------------------------------------------------------------

def storable(value: Any) -> Any:
    """
    `value` (JSON-like) with what PostgreSQL refuses to store replaced: an unpaired surrogate
    (OpenAlex sometimes sends half a pair, which Python's JSON decoder keeps) becomes U+FFFD, NUL
    characters are dropped, and a float that isn't finite becomes None.
    """
    if isinstance(value, str):
        if "\x00" in value:
            value = value.replace("\x00", "")
        try:
            value.encode("utf-8")
        except UnicodeEncodeError:
            # Through UTF-16, which pairs up the surrogates that belong together
            value = value.encode("utf-16", "surrogatepass").decode("utf-16", "replace")
        return value
    if isinstance(value, dict):
        return {storable(k) if isinstance(k, str) else k: storable(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [storable(v) for v in value]
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return value


def whole_number(value: Any, low: int, high: int) -> bool:
    """Whether `value` is an int (not a bool) in low..high"""
    return isinstance(value, int) and not isinstance(value, bool) and low <= value <= high


def clean_snapshot(raw: Any) -> Dict[str, Any]:
    """
    The copy of a paper kept with a saved paper: only the fields the pages show, with long text
    cut short. Raises ValueError("<field>: <reason>") for a missing id or a field of the wrong type.
    """
    if not isinstance(raw, dict):
        raise ValueError("paper: must be an object")
    paper_id = raw.get("id")
    # Checked as it will be stored, so an id of only NULs (dropped by storable) is still empty
    paper_id = storable(paper_id) if isinstance(paper_id, str) else None
    if paper_id is None or not paper_id.strip():
        raise ValueError("id: must be a non-empty string")
    if len(paper_id) > MAX_PAPER_ID_CHARS:
        raise ValueError(f"id: must be at most {MAX_PAPER_ID_CHARS} characters")
    snapshot: Dict[str, Any] = {"id": paper_id}

    def text(field: str, limit: int) -> Optional[str]:
        value = raw.get(field)
        if value is None:
            return None
        if not isinstance(value, str):
            raise ValueError(f"{field}: must be a string or null")
        return storable(value)[:limit]

    snapshot["title"] = text("title", SNAPSHOT_TEXT["title"])
    authors = raw.get("authors")
    if authors is None:
        authors = []
    if not isinstance(authors, list) or not all(isinstance(a, str) for a in authors):
        raise ValueError("authors: must be a list of strings")
    snapshot["authors"] = [storable(a)[:MAX_AUTHOR_CHARS] for a in authors[:MAX_AUTHORS]]
    for field in ("publication_date", "journal", "abstract"):
        snapshot[field] = text(field, SNAPSHOT_TEXT[field])
    for field, limit in SNAPSHOT_LINKS.items():
        link = text(field, limit)
        snapshot[field] = link if link and link.lower().startswith(("http://", "https://")) else None
    citations = raw.get("citations")
    if citations is not None and not whole_number(citations, 0, MAX_CITATIONS):
        raise ValueError(f"citations: must be a whole number from 0 to {MAX_CITATIONS:,}, or null")
    snapshot["citations"] = citations
    open_access = raw.get("open_access")
    if open_access is not None and not isinstance(open_access, bool):
        raise ValueError("open_access: must be true, false or null")
    snapshot["open_access"] = open_access
    snapshot["type"] = text("type", SNAPSHOT_TEXT["type"])
    return snapshot


def filters_from(options: Any) -> Dict[str, Any]:
    """
    The filters of a POST /api/search request worth keeping in its history entry: the ones that
    took effect (the searcher ignores an empty or zero value), of the right type and in a
    sensible range (a year from 1 to 9999, at most a billion citations).
    """
    if not isinstance(options, dict):
        return {}
    filters: Dict[str, Any] = {}
    for key, high in (("from_year", MAX_YEAR), ("to_year", MAX_YEAR), ("min_citations", MAX_CITATIONS)):
        value = options.get(key)
        if whole_number(value, 1, high):
            filters[key] = value
    types = options.get("publication_types")
    if isinstance(types, list):
        kept = [storable(t) for t in types if isinstance(t, str) and t and len(t) <= MAX_PUBLICATION_TYPE_CHARS]
        if kept:
            filters["publication_types"] = kept[:MAX_PUBLICATION_TYPES]
    if options.get("open_access_only") is True:
        filters["open_access_only"] = True
    return filters


def history_query(query: Any) -> str:
    return storable(str(query))[:MAX_QUERY_CHARS]


def saved_at_from(value: Any, now: datetime) -> datetime:
    """When an imported paper was saved: its ISO 8601 saved_at, or `now` if that is missing,
    invalid, before 1970 or in the future. A time without a zone is UTC."""
    if not isinstance(value, str):
        return now
    try:
        saved_at = datetime.fromisoformat(value)
        if saved_at.tzinfo is None:
            saved_at = saved_at.replace(tzinfo=timezone.utc)
        saved_at = saved_at.astimezone(timezone.utc)
    except (ValueError, OverflowError):
        return now
    return saved_at if EARLIEST_SAVED_AT <= saved_at <= now else now


# -- JSON shapes -----------------------------------------------------------------------

def saved_json(row: SavedPaper, collection_ids: Iterable[int]) -> Dict[str, Any]:
    return {"saved_id": row.id, "paper_id": row.paper_id, "saved_at": iso(row.saved_at),
            "collection_ids": sorted(collection_ids), "paper": row.snapshot}


def collection_json(row: Collection, paper_count: int) -> Dict[str, Any]:
    return {"id": row.id, "name": row.name, "paper_count": paper_count, "created_at": iso(row.created_at)}


def history_json(row: SearchHistory, agent_run_id: Optional[int]) -> Dict[str, Any]:
    return {"id": row.id, "mode": row.mode, "query": row.query, "filters": row.filters or {},
            "result_count": row.result_count, "agent_run_id": agent_run_id, "created_at": iso(row.created_at)}


# -- recording searches (called by api_server) -------------------------------------------

def log_failure(db: Optional[Database], what: str, e: Exception) -> None:
    """Log a database failure in one line (database.describe_error)"""
    logger.error(describe_error(db, what, e))


def record_search(mode: str, query: Any, options: Any, result_count: int) -> None:
    """
    Add a search to the signed-in user's history; POST /api/search calls it after a success.
    Nothing happens for a visitor who isn't signed in, when accounts are off, or when the
    session's account is gone or its id belongs to another account. Repeating the user's newest
    search (same mode, query and filters) updates that entry's time and result count instead of
    adding another. Never raises: a failure is logged and the search answers as usual. It leaves
    the session alone, so a slow search never changes the cookie.
    """
    db = None
    try:
        account = auth.session_account()  # The signed cookie only: no query for anonymous visitors
        if account is None:
            return
        user_id = account.user_id
        db = auth.accounts().db
        text, filters, now = history_query(query), filters_from(options), utcnow()
        with db.session() as session:
            # Locked like the library's writes, so identical searches finishing together can't each
            # find the same older entry newest and both add one
            if not lock_user(session, user_id) or auth.account_row(session, account) is None:
                return
            newest = session.scalar(select(SearchHistory).where(SearchHistory.user_id == user_id)
                                    .order_by(SearchHistory.id.desc()).limit(1))
            if newest is not None and (newest.mode, newest.query, newest.filters) == (mode, text, filters):
                newest.created_at = now
                newest.result_count = result_count
            else:
                session.add(SearchHistory(user_id=user_id, mode=mode, query=text, filters=filters,
                                          result_count=result_count, created_at=now))
    except Exception as e:
        log_failure(db, "Could not add the search to the history", e)


def record_agent_run(db: Database, account: auth.SessionAccount, query: Any,
                     result: Dict[str, Any]) -> Optional[int]:
    """
    Keep a successful agent search of a signed-in user (`account`, the session's account when the
    search started): a history entry and its answer (`result`, the body the stream sends, without
    run_id). Returns the run's id, or None if nothing was stored: the account is gone or its id
    belongs to another account by now, or the write failed (logged, never raised).

    The agent stream calls this on its worker thread, so it uses only its arguments: no request,
    session or g.
    """
    try:
        agent = result.get("agent") or {}
        usage = agent.get("usage") or {}
        # Exactly what the stream sends (it serialises with default=str too), minus the run_id
        body = json.loads(json.dumps({key: value for key, value in result.items() if key != "run_id"}, default=str))
        stored = storable(body)
        with db.session() as session:
            if auth.account_row(session, account, lock=True) is None:
                return None
            entry = SearchHistory(user_id=account.user_id, mode="agent", query=history_query(query), filters={},
                                  result_count=len(result.get("results") or []), created_at=utcnow())
            session.add(entry)
            session.flush()
            run = AgentRun(search_id=entry.id, model=str(agent.get("model") or "")[:100],
                           steps=int(agent.get("steps") or 0), llm_calls=int(usage.get("llm_calls") or 0),
                           prompt_tokens=int(usage.get("prompt_tokens") or 0),
                           completion_tokens=int(usage.get("completion_tokens") or 0),
                           tool_calls=len(agent.get("trace") or []),
                           processing_time=float((result.get("metadata") or {}).get("processing_time") or 0),
                           result=stored, created_at=entry.created_at)
            session.add(run)
            session.flush()
            return run.id
    except Exception as e:
        log_failure(db, "Could not save the agent run", e)
        return None


# -- endpoints ---------------------------------------------------------------------------

bp = Blueprint("library", __name__, url_prefix="/api")


@bp.errorhandler(SQLAlchemyError)
def database_unavailable(e):
    log_failure(auth.accounts().db, "Library database error", e)
    return auth.error("unavailable", auth.UNAVAILABLE_MESSAGE, 503)


def invalid(message: str):
    return auth.error("validation", message, 400)


def not_found(what: str):
    return auth.error("not_found", f"{what} not found", 404)


def signed_out():
    return auth.error("unauthenticated", "Sign in to continue.", 401)


def current_user_id() -> int:
    return auth.current_user().id  # login_required has loaded the user


def database_session():
    return auth.accounts().db.session()


def lock_user(session, user_id: int) -> bool:
    """
    Take the user's row for the rest of the transaction (PostgreSQL; SQLite has one writer anyway),
    so their writes run one at a time: the caps hold exactly, two saves of the same paper can't both
    insert, and a delete can't remove a row while another write is using it (which would turn that
    write into an error). Every write here calls it first, deletes included. FOR NO KEY UPDATE
    doesn't block inserts that only refer to the user (the agent's saved runs). False if the user no
    longer exists.
    """
    row = session.execute(select(User.id).where(User.id == user_id).with_for_update(key_share=True)).first()
    return row is not None


def owned(session, model, row_id: int, user_id: int):
    """The user's row of `model` with this id, or None (also for someone else's)"""
    if row_id > MAX_ID:
        return None
    return session.scalar(select(model).where(model.id == row_id, model.user_id == user_id))


def delete_owned(model, row_id: int, user_id: int) -> Optional[int]:
    """
    Delete the user's row of `model` with this id; the number of rows deleted (0 or 1), or None
    if the user no longer exists
    """
    if row_id > MAX_ID:
        return 0
    with database_session() as session:
        if not lock_user(session, user_id):
            return None
        return session.execute(delete(model).where(model.id == row_id, model.user_id == user_id)).rowcount


def memberships(session, user_id: int, saved_ids: Optional[List[int]] = None) -> Dict[int, List[int]]:
    """{saved paper id: [ids of the collections it is in]} for the user's papers (or just `saved_ids`)"""
    query = select(CollectionPaper.saved_paper_id, CollectionPaper.collection_id)
    if saved_ids is None:
        # Through the user's collections: no index on collection_papers starts with user_id, so
        # filtering it by user_id alone would read every user's rows
        query = query.join(Collection, (Collection.id == CollectionPaper.collection_id)
                           & (Collection.user_id == CollectionPaper.user_id)).where(Collection.user_id == user_id)
    else:
        query = query.where(CollectionPaper.user_id == user_id, CollectionPaper.saved_paper_id.in_(saved_ids))
    found: Dict[int, List[int]] = {}
    for saved_id, collection_id in session.execute(query):
        found.setdefault(saved_id, []).append(collection_id)
    return found


def newest_saved_first(query):
    return query.order_by(SavedPaper.saved_at.desc(), SavedPaper.id.desc())


def paper_count(session, collection_id: int) -> int:
    return session.scalar(select(func.count()).select_from(CollectionPaper)
                          .where(CollectionPaper.collection_id == collection_id))


def body_object():
    data = request.get_json(silent=True)
    return data if isinstance(data, dict) else None


# Saved papers

@bp.get("/saved")
@auth.login_required
def list_saved():
    """The user's saved papers, newest first, each with its snapshot and collections"""
    user_id = current_user_id()
    with database_session() as session:
        rows = session.scalars(newest_saved_first(select(SavedPaper).where(SavedPaper.user_id == user_id))).all()
        collections = memberships(session, user_id)
        papers = [saved_json(row, collections.get(row.id, [])) for row in rows]
    return jsonify({"status": "success", "papers": papers})


@bp.get("/saved/ids")
@auth.login_required
def list_saved_ids():
    """Which papers the user has saved (for bookmark buttons), newest first"""
    user_id = current_user_id()
    with database_session() as session:
        rows = session.execute(newest_saved_first(
            select(SavedPaper.id, SavedPaper.paper_id).where(SavedPaper.user_id == user_id))).all()
    return jsonify({"status": "success", "saved": [{"saved_id": saved_id, "paper_id": paper_id}
                                                   for saved_id, paper_id in rows]})


@bp.get("/saved/<int:saved_id>")
@auth.login_required
def get_saved(saved_id: int):
    """One saved paper, with its snapshot"""
    user_id = current_user_id()
    with database_session() as session:
        row = owned(session, SavedPaper, saved_id, user_id)
        if row is None:
            return not_found("Saved paper")
        saved = saved_json(row, memberships(session, user_id, [row.id]).get(row.id, []))
    return jsonify({"status": "success", "saved": saved})


@bp.post("/saved")
@auth.login_required
def save_paper():
    """Save a paper: 201 when new, 200 when it was saved already (its snapshot is refreshed)"""
    data = body_object()
    if data is None or "paper" not in data:
        return invalid('paper: required, as {"paper": {...}}')
    try:
        snapshot = clean_snapshot(data["paper"])
    except ValueError as e:
        return invalid(str(e))
    user_id = current_user_id()
    with database_session() as session:
        if not lock_user(session, user_id):
            return signed_out()
        row = session.scalar(select(SavedPaper).where(SavedPaper.user_id == user_id,
                                                      SavedPaper.paper_id == snapshot["id"]))
        created = row is None
        if created:
            count = session.scalar(select(func.count()).select_from(SavedPaper).where(SavedPaper.user_id == user_id))
            if count >= MAX_SAVED_PAPERS:
                return auth.error("limit", f"You can save up to {MAX_SAVED_PAPERS:,} papers. "
                                           "Remove some to save more.", 409)
            row = SavedPaper(user_id=user_id, paper_id=snapshot["id"], snapshot=snapshot, saved_at=utcnow())
            session.add(row)
        else:
            row.snapshot = snapshot  # saved_at stays
        session.flush()
        saved = saved_json(row, memberships(session, user_id, [row.id]).get(row.id, []))
    return jsonify({"status": "success", "saved": saved}), 201 if created else 200


@bp.delete("/saved/<int:saved_id>")
@auth.login_required
def unsave_paper(saved_id: int):
    """Unsave a paper, which also takes it out of every collection"""
    deleted = delete_owned(SavedPaper, saved_id, current_user_id())
    if deleted is None:
        return signed_out()
    if not deleted:
        return not_found("Saved paper")
    return jsonify({"status": "success"})


@bp.delete("/saved")
@auth.login_required
def clear_saved():
    """Unsave every paper"""
    user_id = current_user_id()
    with database_session() as session:
        if not lock_user(session, user_id):
            return signed_out()
        deleted = session.execute(delete(SavedPaper).where(SavedPaper.user_id == user_id)).rowcount
    return jsonify({"status": "success", "deleted": deleted})


@bp.post("/saved/import")
@auth.login_required
def import_saved():
    """
    Save a batch of papers (e.g. those saved in the browser), keeping each one's saved_at. Each
    paper counts once: imported, a duplicate (already saved; the saved copy stays), invalid, or
    over the limit.
    """
    data = body_object()
    papers = data.get("papers") if data is not None else None
    if not isinstance(papers, list) or not 1 <= len(papers) <= IMPORT_BATCH_MAX:
        return invalid(f"papers: must be a list of 1 to {IMPORT_BATCH_MAX} papers")
    user_id = current_user_id()
    counts = {"imported": 0, "duplicates": 0, "invalid": 0, "over_limit": 0}
    now = utcnow()
    with database_session() as session:
        if not lock_user(session, user_id):
            return signed_out()
        saved = set(session.scalars(select(SavedPaper.paper_id).where(SavedPaper.user_id == user_id)))
        for item in papers:
            try:
                snapshot = clean_snapshot(item)
            except ValueError:
                counts["invalid"] += 1
                continue
            if snapshot["id"] in saved:
                counts["duplicates"] += 1
            elif len(saved) >= MAX_SAVED_PAPERS:
                counts["over_limit"] += 1
            else:
                session.add(SavedPaper(user_id=user_id, paper_id=snapshot["id"], snapshot=snapshot,
                                       saved_at=saved_at_from(item.get("saved_at"), now)))
                saved.add(snapshot["id"])
                counts["imported"] += 1
    return jsonify({"status": "success", **counts})


# Collections

def collection_name(data: Optional[Dict]) -> Tuple[Optional[str], Any]:
    """(the trimmed name, None), or (None, a 400 response)"""
    name = data.get("name") if data is not None else None
    if not isinstance(name, str):
        return None, invalid("name: required, as text")
    name = name.strip()
    if not 1 <= len(name) <= MAX_COLLECTION_NAME:
        return None, invalid(f"name: must be 1 to {MAX_COLLECTION_NAME} characters")
    if any(unicodedata.category(c) == "Cc" for c in name):
        return None, invalid("name: must not contain control characters")
    if any(unicodedata.category(c) == "Cs" for c in name):
        # Half a surrogate pair (JSON "\ud800"): not text the database can store
        return None, invalid("name: must not contain unpaired surrogates")
    return name, None


def name_taken(name: str):
    return auth.error("conflict", f'You already have a collection called "{name}".', 409)


def has_collection_named(session, user_id: int, name: str, other_than: Optional[int] = None) -> bool:
    query = select(Collection.id).where(Collection.user_id == user_id, Collection.name == name)
    if other_than is not None:
        query = query.where(Collection.id != other_than)
    return session.scalar(query.limit(1)) is not None


@bp.get("/collections")
@auth.login_required
def list_collections():
    """The user's collections by name, with how many papers each holds"""
    count = (select(func.count()).select_from(CollectionPaper)
             .where(CollectionPaper.collection_id == Collection.id).scalar_subquery())
    with database_session() as session:
        rows = session.execute(select(Collection, count).where(Collection.user_id == current_user_id())
                               .order_by(func.lower(Collection.name), Collection.name, Collection.id)).all()
        collections = [collection_json(row, papers) for row, papers in rows]
    return jsonify({"status": "success", "collections": collections})


@bp.post("/collections")
@auth.login_required
def create_collection():
    name, problem = collection_name(body_object())
    if problem is not None:
        return problem
    user_id = current_user_id()
    try:
        with database_session() as session:
            if not lock_user(session, user_id):
                return signed_out()
            if has_collection_named(session, user_id, name):
                return name_taken(name)
            count = session.scalar(select(func.count()).select_from(Collection).where(Collection.user_id == user_id))
            if count >= MAX_COLLECTIONS:
                return auth.error("limit", f"You can have up to {MAX_COLLECTIONS} collections.", 409)
            row = Collection(user_id=user_id, name=name, created_at=utcnow())
            session.add(row)
            session.flush()
            collection = collection_json(row, 0)
    except IntegrityError:
        return name_taken(name)  # Created at the same moment elsewhere (the lock makes this rare)
    return jsonify({"status": "success", "collection": collection}), 201


@bp.get("/collections/<int:collection_id>")
@auth.login_required
def get_collection(collection_id: int):
    """A collection and its papers, the most recently added first"""
    user_id = current_user_id()
    with database_session() as session:
        row = owned(session, Collection, collection_id, user_id)
        if row is None:
            return not_found("Collection")
        papers = session.scalars(
            select(SavedPaper).join(CollectionPaper, (CollectionPaper.saved_paper_id == SavedPaper.id)
                                    & (CollectionPaper.user_id == SavedPaper.user_id))
            .where(CollectionPaper.collection_id == row.id, CollectionPaper.user_id == user_id)
            .order_by(CollectionPaper.added_at.desc(), CollectionPaper.saved_paper_id.desc())).all()
        collections = memberships(session, user_id, [paper.id for paper in papers])
        body = {"status": "success", "collection": collection_json(row, len(papers)),
                "papers": [saved_json(paper, collections.get(paper.id, [])) for paper in papers]}
    return jsonify(body)


@bp.patch("/collections/<int:collection_id>")
@auth.login_required
def rename_collection(collection_id: int):
    name, problem = collection_name(body_object())
    if problem is not None:
        return problem
    user_id = current_user_id()
    try:
        with database_session() as session:
            if not lock_user(session, user_id):
                return signed_out()
            row = owned(session, Collection, collection_id, user_id)
            if row is None:
                return not_found("Collection")
            if has_collection_named(session, user_id, name, other_than=row.id):
                return name_taken(name)
            row.name = name
            session.flush()
            collection = collection_json(row, paper_count(session, row.id))
    except IntegrityError:
        return name_taken(name)
    return jsonify({"status": "success", "collection": collection})


@bp.delete("/collections/<int:collection_id>")
@auth.login_required
def delete_collection(collection_id: int):
    """Delete a collection; its papers stay saved"""
    deleted = delete_owned(Collection, collection_id, current_user_id())
    if deleted is None:
        return signed_out()
    if not deleted:
        return not_found("Collection")
    return jsonify({"status": "success"})


def collection_and_paper(session, collection_id: int, saved_id: int, user_id: int):
    """(None, a 404) unless both the collection and the saved paper are the user's"""
    if owned(session, Collection, collection_id, user_id) is None:
        return not_found("Collection")
    if owned(session, SavedPaper, saved_id, user_id) is None:
        return not_found("Saved paper")
    return None


@bp.put("/collections/<int:collection_id>/papers/<int:saved_id>")
@auth.login_required
def add_to_collection(collection_id: int, saved_id: int):
    """Put a saved paper in a collection (doing it again changes nothing)"""
    user_id = current_user_id()
    with database_session() as session:
        if not lock_user(session, user_id):
            return signed_out()
        problem = collection_and_paper(session, collection_id, saved_id, user_id)
        if problem is not None:
            return problem
        if session.get(CollectionPaper, (collection_id, saved_id)) is None:
            session.add(CollectionPaper(collection_id=collection_id, saved_paper_id=saved_id, user_id=user_id,
                                        added_at=utcnow()))
    return jsonify({"status": "success"})


@bp.delete("/collections/<int:collection_id>/papers/<int:saved_id>")
@auth.login_required
def remove_from_collection(collection_id: int, saved_id: int):
    """Take a paper out of a collection; it stays saved (doing it again changes nothing)"""
    user_id = current_user_id()
    with database_session() as session:
        if not lock_user(session, user_id):
            return signed_out()
        problem = collection_and_paper(session, collection_id, saved_id, user_id)
        if problem is not None:
            return problem
        session.execute(delete(CollectionPaper).where(CollectionPaper.collection_id == collection_id,
                                                      CollectionPaper.saved_paper_id == saved_id,
                                                      CollectionPaper.user_id == user_id))
    return jsonify({"status": "success"})


# History and saved agent answers

def int_arg(name: str, default: Optional[int], low: int, high: int) -> Tuple[Optional[int], Any]:
    """(the query parameter `name` as an int in low..high, or `default` when absent, None), or (None, a 400)"""
    value = request.args.get(name)
    if value is None:
        return default, None
    if re.fullmatch(r"[0-9]{1,19}", value) and low <= int(value) <= high:
        return int(value), None
    return None, invalid(f"{name}: must be a whole number from {low} to {high}")


@bp.get("/history")
@auth.login_required
def list_history():
    """The user's searches, newest first, `limit` at a time; next_before fetches the next page"""
    limit, problem = int_arg("limit", HISTORY_PAGE, 1, HISTORY_PAGE_MAX)
    if problem is not None:
        return problem
    before, problem = int_arg("before", None, 1, MAX_ID)
    if problem is not None:
        return problem
    query = (select(SearchHistory, AgentRun.id).outerjoin(AgentRun, AgentRun.search_id == SearchHistory.id)
             .where(SearchHistory.user_id == current_user_id())
             .order_by(SearchHistory.id.desc()).limit(limit + 1))
    if before is not None:
        query = query.where(SearchHistory.id < before)
    with database_session() as session:
        rows = session.execute(query).all()
        entries = [history_json(row, run_id) for row, run_id in rows[:limit]]
    next_before = entries[-1]["id"] if len(rows) > limit else None
    return jsonify({"status": "success", "entries": entries, "next_before": next_before})


@bp.delete("/history/<int:entry_id>")
@auth.login_required
def delete_history_entry(entry_id: int):
    """Delete a history entry, and its agent answer if it has one"""
    deleted = delete_owned(SearchHistory, entry_id, current_user_id())
    if deleted is None:
        return signed_out()
    if not deleted:
        return not_found("History entry")
    return jsonify({"status": "success"})


@bp.delete("/history")
@auth.login_required
def clear_history():
    """Delete the whole history, agent answers included"""
    user_id = current_user_id()
    with database_session() as session:
        if not lock_user(session, user_id):
            return signed_out()
        deleted = session.execute(delete(SearchHistory).where(SearchHistory.user_id == user_id)).rowcount
    return jsonify({"status": "success", "deleted": deleted})


@bp.get("/agent-runs/<int:run_id>")
@auth.login_required
def get_agent_run(run_id: int):
    """A saved agent answer: the stream's result event as it was sent, with its run_id"""
    if run_id > MAX_ID:
        return not_found("Agent run")
    with database_session() as session:
        found = session.execute(
            select(AgentRun, SearchHistory.query).join(SearchHistory, SearchHistory.id == AgentRun.search_id)
            .where(AgentRun.id == run_id, SearchHistory.user_id == current_user_id())).first()
        if found is None:
            return not_found("Agent run")
        run, query = found
        body = {"id": run.id, "created_at": iso(run.created_at), "query": query,
                "result": {**(run.result or {}), "run_id": run.id}}
    return jsonify({"status": "success", "run": body})
