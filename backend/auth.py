"""
Accounts: sign-in with GitHub or Google, the session, and the /api/me and /api/auth/* endpoints.

Sign-in is optional. It is on when the app has a database (DATABASE_URL), at least one OAuth
app (a GITHUB_OAUTH_* or GOOGLE_OAUTH_* pair) and a SECRET_KEY; otherwise /api/me says
accounts_enabled: false and everything else works without an account.

The session is Flask's signed cookie: it holds the user's id with a keyed hash of the identity
they signed in with (so it signs in only that account, whatever happens to ids), when they signed
in (a session ends 14 days later, however often the cookie is sent again), a CSRF token, and
during a sign-in the flow's state, PKCE verifier and where to go afterwards. There is no session
table, and visitors who never start a sign-in get no cookie. Writes by a signed-in user
need the CSRF token (X-CSRF-Token, from /api/me) and, when the browser sends one, an Origin equal
to PUBLIC_URL's.

This module never imports api_server: the app puts an AccountsState in
app.extensions["litfinder_accounts"], and the views read it from there.
"""
import functools
import hashlib
import hmac
import logging
import re
import secrets
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, Optional
from urllib.parse import urlsplit

from flask import Blueprint, current_app, g, jsonify, redirect, request, session
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from database import Database, describe_error, iso
from models import User
from oauth import (Identity, OAuthError, OAuthHTTP, Provider, authorization_url, exchange_code, fetch_identity,
                   new_pkce)

SESSION_LIFETIME = timedelta(days=14)  # From sign-in (the session's "since"); nothing renews it
OAUTH_FLOW_TTL = 600  # Seconds a sign-in may take at the provider
COOKIE_NAME = "litfinder_session"
SECURE_COOKIE_NAME = "__Host-litfinder_session"
UNSAFE_METHODS = ("POST", "PUT", "PATCH", "DELETE")
LOCAL_HOSTS = ("localhost", "127.0.0.1", "::1")

PUBLIC_URL_ERROR = ("PUBLIC_URL must be an https:// origin such as https://example.com "
                    "(http is allowed for localhost only)")
SECRET_KEY_ERROR = ("SECRET_KEY must be at least 32 characters when sign-in is enabled "
                    "(python -c 'import secrets; print(secrets.token_hex(32))')")
UNAVAILABLE_MESSAGE = "Accounts are temporarily unavailable. Please try again later."

logger = logging.getLogger("auth")


@dataclass
class AccountsState:
    """What the accounts code needs from the app; tests swap in their own"""
    db: Optional[Database]
    providers: Dict[str, Provider]
    public_url: str
    http: OAuthHTTP


@dataclass(frozen=True)
class SessionAccount:
    """
    The account a session cookie was made for, read from the signed cookie alone: the user's id
    and identity_hash() of the identity they signed in with. account_row() checks both against
    the database. It holds the key the hash is made with, so code without the app (the agent
    stream's worker thread) can check it too.
    """
    user_id: int
    identity: str
    key: Any = field(repr=False)


@dataclass
class UserInfo:
    """The signed-in user, as /api/me shows them"""
    id: int
    name: str
    login: Optional[str]
    provider: str
    avatar_url: Optional[str]
    created_at: datetime

    def to_json(self) -> Dict[str, Any]:
        return {"id": self.id, "name": self.name, "login": self.login, "provider": self.provider,
                "avatar_url": self.avatar_url, "created_at": iso(self.created_at)}


# -- configuration -------------------------------------------------------------

def _public_url_parts(url: Any):
    """urlsplit(url) when url is exactly scheme://host[:port], else None"""
    if not isinstance(url, str) or not re.fullmatch(
            r"https?://(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::[0-9]{1,5})?", url):
        return None
    parts = urlsplit(url)
    try:
        parts.port  # Raises ValueError for a port out of range
    except ValueError:
        return None
    return parts if parts.hostname else None


def public_origin(url: str) -> str:
    """The Origin header a browser sends from a page at `url` (PUBLIC_URL)"""
    parts = urlsplit(url)
    host = parts.hostname or ""
    if ":" in host:
        host = f"[{host}]"
    port = parts.port
    default = {"http": 80, "https": 443}.get(parts.scheme)
    return f"{parts.scheme}://{host}" + (f":{port}" if port is not None and port != default else "")


def validate_accounts_config(config: Any) -> None:
    """
    Raise ValueError when the account settings can't work together. `config` has the attributes
    of api_server.Config: the four OAuth variables, DATABASE_URL, SECRET_KEY and PUBLIC_URL.

    Without an OAuth app sign-in is off and none of the others is used, so only a half-set
    client id and secret pair is refused: a site that doesn't offer sign-in never fails to start
    over them (in production PUBLIC_URL comes from SITE_ADDRESS, which Caddy reads more freely).
    """
    configured = False
    for provider in ("GITHUB", "GOOGLE"):
        client_id = getattr(config, f"{provider}_OAUTH_CLIENT_ID", None)
        client_secret = getattr(config, f"{provider}_OAUTH_CLIENT_SECRET", None)
        if bool(client_id) != bool(client_secret):
            raise ValueError(f"Set both {provider}_OAUTH_CLIENT_ID and {provider}_OAUTH_CLIENT_SECRET, or neither")
        configured = configured or bool(client_id)
    if not configured:
        return
    if not getattr(config, "DATABASE_URL", None):
        raise ValueError("Sign-in needs a database: set DATABASE_URL")
    if len(getattr(config, "SECRET_KEY", None) or "") < 32:
        raise ValueError(SECRET_KEY_ERROR)
    parts = _public_url_parts(getattr(config, "PUBLIC_URL", None))
    if parts is None or (parts.scheme == "http" and parts.hostname not in LOCAL_HOSTS):
        raise ValueError(PUBLIC_URL_ERROR)


def cookie_settings(public_url: str) -> Dict[str, Any]:
    """
    Flask's session cookie settings for a site at `public_url`. On https the cookie is Secure and
    named with the __Host- prefix, which browsers accept only from a secure origin, for Path=/
    and without a Domain, so no other host (say another *.sslip.io name) can set it. On http (a
    local dev server) it is litfinder_session, without Secure, because not every browser keeps a
    Secure cookie from http://localhost.

    The cookie is sent only when the session changes (sign-in, sign-out, deleting the account), not
    with every response. Otherwise a slow request that was already running when the user signed
    out (a search can take minutes) would answer with the old cookie and sign them in again.
    """
    https = public_url.startswith("https://")
    return {
        "SESSION_COOKIE_NAME": SECURE_COOKIE_NAME if https else COOKIE_NAME,
        "SESSION_COOKIE_SECURE": https,
        "SESSION_COOKIE_HTTPONLY": True,
        # Lax, not Strict: the cookie must come along on the top-level GET back from the provider
        "SESSION_COOKIE_SAMESITE": "Lax",
        "SESSION_COOKIE_PATH": "/",
        "SESSION_COOKIE_DOMAIN": None,
        "PERMANENT_SESSION_LIFETIME": SESSION_LIFETIME,
        "SESSION_REFRESH_EACH_REQUEST": False,
    }


class RedactOAuthParams(logging.Filter):
    """
    Masks the code and state of OAuth callbacks in the request lines the Werkzeug dev server
    logs. (gunicorn, as the Docker image runs it, keeps no access log.)
    """
    PATTERN = re.compile(r"([?&](?:code|state)=)[^&\s\"]*")

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.msg, str):
            record.msg = self.PATTERN.sub(r"\1***", record.msg)
        if isinstance(record.args, tuple):
            record.args = tuple(self.PATTERN.sub(r"\1***", a) if isinstance(a, str) else a for a in record.args)
        return True


# -- state and the session -------------------------------------------------------

def accounts() -> AccountsState:
    return current_app.extensions["litfinder_accounts"]


def accounts_enabled() -> bool:
    """Sign-in works: a database, a provider and a secret key. Views write to the session only then."""
    state = accounts()
    return state.db is not None and bool(state.providers) and bool(current_app.secret_key)


def identity_hash(key: Any, provider: str, subject: str) -> str:
    """
    A keyed hash of a sign-in identity (the provider and the provider's id for the account),
    kept in the session next to the user's id. An id alone can name someone else: a database
    restored from a backup gives new accounts the ids of the accounts created after the backup,
    whose cookies are still valid. The key is SECRET_KEY, so the cookie, which is signed but not
    encrypted, doesn't show the provider's id.
    """
    key_bytes = key.encode("utf-8") if isinstance(key, str) else bytes(key)
    message = f"litfinder-session-identity:{provider}:{subject}".encode("utf-8", "surrogatepass")
    return hmac.new(key_bytes, message, hashlib.sha256).hexdigest()[:32]


def signed_in_recently(since: Any) -> bool:
    """
    Whether a session whose user signed in at `since` (Unix seconds) is still within
    SESSION_LIFETIME. Measured from the sign-in itself, not from the cookie's signing time: Flask
    signs the cookie again whenever the session changes (starting another sign-in does that), and
    that must not make a session last longer.
    """
    if not isinstance(since, int) or isinstance(since, bool):
        return False
    return time.time() - since <= SESSION_LIFETIME.total_seconds()


def session_account() -> Optional[SessionAccount]:
    """
    The account the session was made for, from the signed cookie alone, without asking the
    database (so a visitor who isn't signed in costs no query); None if there is none, or if the
    sign-in was more than SESSION_LIFETIME ago. Check it with account_row() before trusting it.
    """
    if not accounts_enabled():
        return None
    user_id, identity = session.get("uid"), session.get("ident")
    if not isinstance(user_id, int) or isinstance(user_id, bool) or not isinstance(identity, str) or not identity:
        return None
    if not signed_in_recently(session.get("since")):
        return None
    return SessionAccount(user_id, identity, current_app.secret_key)


def account_row(db_session, account: SessionAccount, lock: bool = False) -> Optional[User]:
    """
    The session's user row: the one with its id, if that row has the identity the session was
    made for. None if the account was deleted or its id now belongs to another account. With
    lock=True the row stays locked (FOR KEY SHARE on PostgreSQL) until the transaction ends, so
    it can't be deleted or replaced before the caller's writes for it. Uses only its arguments.
    """
    query = select(User).where(User.id == account.user_id)
    if lock:
        query = query.with_for_update(read=True, key_share=True)
    row = db_session.scalar(query)
    if row is None or not same_token(identity_hash(account.key, row.provider, row.provider_subject),
                                     account.identity):
        return None
    return row


def current_user() -> Optional[UserInfo]:
    """
    The signed-in user, or None. A session whose account is gone, whose id now belongs to another
    account, that has no identity hash or whose sign-in is too long ago is cleared.
    """
    if not accounts_enabled():
        return None
    if "litfinder_user" in g:
        return g.litfinder_user
    user = None
    account = session_account()
    if account is not None:
        with accounts().db.session() as db_session:
            row = account_row(db_session, account)
            if row is not None:
                user = UserInfo(id=row.id, name=row.display_name, login=row.login, provider=row.provider,
                                avatar_url=row.avatar_url, created_at=row.created_at)
    if user is None and "uid" in session:
        session.clear()  # E.g. the account was deleted from another browser
    g.litfinder_user = user
    return user


def same_token(given: Any, expected: Any) -> bool:
    """Constant-time comparison that also accepts non-ASCII input (compare_digest raises on non-ASCII str)"""
    return (isinstance(given, str) and isinstance(expected, str) and bool(given) and bool(expected)
            and hmac.compare_digest(given.encode("utf-8"), expected.encode("utf-8")))


def error(code: str, message: str, status: int):
    """A JSON error response: {"status": "error", "message": ..., "code": ...}"""
    response = jsonify({"status": "error", "message": message, "code": code})
    response.status_code = status
    return response


def check_csrf():
    """None if this write may go ahead, else a 403: a foreign Origin, or a missing or wrong CSRF token"""
    origin = request.headers.get("Origin")
    if origin is not None and origin != public_origin(accounts().public_url):
        return error("csrf", "This request came from another site.", 403)
    if not same_token(request.headers.get("X-CSRF-Token"), session.get("csrf")):
        return error("csrf", "The request's security token is missing or out of date. Reload the page and try again.",
                     403)
    return None


def login_required(view: Callable) -> Callable:
    """503 when accounts are off, 401 when nobody is signed in, and the CSRF check on writes"""
    @functools.wraps(view)
    def wrapper(*args, **kwargs):
        if not accounts_enabled():
            return error("accounts_disabled", "Sign-in isn't set up on this server.", 503)
        if current_user() is None:
            return error("unauthenticated", "Sign in to continue.", 401)
        if request.method in UNSAFE_METHODS:
            problem = check_csrf()
            if problem is not None:
                return problem
        return view(*args, **kwargs)
    return wrapper


def safe_next(value: Any) -> str:
    """A path on this site to return to after signing in; "/" for anything else"""
    if (not isinstance(value, str) or not value or len(value) > 512
            or any(ord(c) < 0x20 or c in "\\\x7f" for c in value)):
        return "/"
    if not value.startswith("/") or value.startswith("//") or value.startswith("/api/"):
        return "/"
    parts = urlsplit(value)
    return "/" if parts.scheme or parts.netloc else value


def upsert_user(identity: Identity) -> int:
    """The id of the user with this identity, created on the first sign-in; refreshes the profile"""
    try:
        return _upsert_user(accounts().db, identity)
    except IntegrityError:
        # Two first sign-ins of the same account raced, and the other one inserted the row
        return _upsert_user(accounts().db, identity)


def _upsert_user(db: Database, identity: Identity) -> int:
    with db.session() as db_session:
        now = datetime.now(timezone.utc)
        user = db_session.scalar(select(User).where(User.provider == identity.provider,
                                                    User.provider_subject == identity.subject))
        if user is None:
            user = User(provider=identity.provider, provider_subject=identity.subject, created_at=now)
            db_session.add(user)
        user.login = identity.login
        user.display_name = identity.display_name
        user.avatar_url = identity.avatar_url
        user.last_login_at = now
        db_session.flush()
        return user.id


def log_database_error(what: str, e: Exception) -> None:
    # One line, without the SQL and its parameters (a provider's account id, a name)
    logger.error(describe_error(accounts().db, what, e))


# -- endpoints ---------------------------------------------------------------------

bp = Blueprint("auth", __name__, url_prefix="/api")


@bp.errorhandler(SQLAlchemyError)
def database_unavailable(e):
    log_database_error("Accounts database error", e)
    return error("unavailable", UNAVAILABLE_MESSAGE, 503)


def redirect_uri(provider: str) -> str:
    # Always from PUBLIC_URL, never from the request's Host header
    return f"{accounts().public_url}/api/auth/{provider}/callback"


def auth_error(code: str):
    return redirect(f"{accounts().public_url}/?auth_error={code}")


@bp.get("/me")
def me():
    """Whether sign-in is available, and who is signed in (with their CSRF token)"""
    if not accounts_enabled():
        return jsonify({"status": "success", "accounts_enabled": False, "providers": [], "user": None,
                        "csrf_token": None})
    user = current_user()
    token = None
    if user is not None:
        token = session.get("csrf")
        if not isinstance(token, str) or not token:
            token = session["csrf"] = secrets.token_urlsafe(32)
    return jsonify({"status": "success", "accounts_enabled": True, "providers": list(accounts().providers),
                    "user": user.to_json() if user else None, "csrf_token": token})


@bp.delete("/me")
@login_required
def delete_me():
    """Delete the account and everything saved in it, and sign out"""
    user_id = current_user().id
    with accounts().db.session() as db_session:
        # The database deletes the user's saved papers, collections, history and agent runs
        db_session.execute(delete(User).where(User.id == user_id))
    session.clear()
    return jsonify({"status": "success"})


@bp.get("/auth/<any(github, google):provider>/login")
def login(provider: str):
    """Start signing in: send the browser to the provider. ?next= is the page to return to."""
    state = accounts()
    if not accounts_enabled() or provider not in state.providers:
        return redirect("/?auth_error=unavailable")
    next_path = safe_next(request.args.get("next"))
    oauth_state = secrets.token_urlsafe(32)
    verifier, challenge = new_pkce()
    # One sign-in at a time per browser: a second one replaces this
    session["oauth"] = {"provider": provider, "state": oauth_state, "verifier": verifier, "next": next_path,
                        "at": int(time.time())}
    return redirect(authorization_url(state.providers[provider], redirect_uri(provider), oauth_state, challenge))


@bp.get("/auth/<any(github, google):provider>/callback")
def callback(provider: str):
    """The provider sends the browser back here with a code (or an error)"""
    state = accounts()
    # Before touching the session: without a secret key it is read-only
    if not accounts_enabled() or provider not in state.providers:
        return auth_error("unavailable")
    flow = session.pop("oauth", None)
    if (not isinstance(flow, dict) or flow.get("provider") != provider or not isinstance(flow.get("at"), int)
            or time.time() - flow["at"] > OAUTH_FLOW_TTL):
        return auth_error("expired")
    if not same_token(request.args.get("state"), flow.get("state")):
        return auth_error("state")
    code = request.args.get("code")
    if request.args.get("error") is not None or not code:
        return auth_error("denied")
    try:
        token = exchange_code(state.http, state.providers[provider], code, redirect_uri(provider),
                              str(flow.get("verifier") or ""))
        identity = fetch_identity(state.http, state.providers[provider], token)
    except OAuthError as e:
        logger.warning(f"Sign-in with {provider} failed: {type(e).__name__}: {e}")
        return auth_error("provider")
    try:
        user_id = upsert_user(identity)
    except SQLAlchemyError as e:
        log_database_error(f"Sign-in with {provider} failed", e)
        return auth_error("unavailable")
    session.clear()
    session["uid"] = user_id
    session["ident"] = identity_hash(current_app.secret_key, identity.provider, identity.subject)
    session["since"] = int(time.time())
    session["csrf"] = secrets.token_urlsafe(32)
    session.permanent = True
    return redirect(state.public_url + safe_next(flow.get("next")))


@bp.post("/auth/logout")
def logout():
    """Sign out in this browser"""
    if session_account() is None:  # Not signed in (and nothing to do when accounts are off)
        return jsonify({"status": "success"})
    problem = check_csrf()
    if problem is not None:
        return problem
    session.clear()
    return jsonify({"status": "success"})
