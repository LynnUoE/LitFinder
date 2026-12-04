"""
Sign-in with GitHub or Google: the client side of the OAuth 2.0 authorization-code flow, with
PKCE (S256), over `requests`.

The flow (auth.py drives it):
1. authorization_url() sends the browser to the provider, with a random `state` and a PKCE
   challenge.
2. The provider sends the browser back with a `code`; exchange_code() trades it, with the client
   secret and the PKCE verifier, for an access token.
3. fetch_identity() reads the user's public profile with that token, which is then dropped.

GitHub is asked for no scope (the public profile only) and Google for "openid profile"; neither
is asked for an email address. No ID token is used, so no JWT is verified: the profile comes from
the provider's user endpoint, over TLS, with the token its token endpoint has just issued.

OAuthHTTP is the only code here that touches the network; the tests replace it with a fake.
Nothing here logs, and no OAuthError message contains a code, token, verifier or secret.
"""
import base64
import hashlib
import re
import secrets
from dataclasses import dataclass, field
from typing import Any, Dict, Optional, Tuple
from urllib.parse import urlencode, urlsplit

import requests

USER_AGENT = "LitFinder"  # GitHub's API refuses requests without a User-Agent

# Profile pictures are shown only from these hosts, which the page's Content-Security-Policy allows
AVATAR_HOSTS = ("avatars.githubusercontent.com",)
AVATAR_HOST_SUFFIXES = (".googleusercontent.com",)
MAX_DISPLAY_NAME = 200
MAX_LOGIN = 255
MAX_SUBJECT = 255
MAX_AVATAR_URL = 500


@dataclass(frozen=True)
class Provider:
    """An OAuth app at a provider, and the provider's endpoints"""
    name: str
    client_id: str
    client_secret: str = field(repr=False)  # Never shown in logs or test output
    authorize_url: str
    token_url: str
    userinfo_url: str
    scope: str  # Space-separated; empty asks for none
    extra_params: Dict[str, str] = field(default_factory=dict)


@dataclass
class Identity:
    """Who signed in: `subject` is the provider's permanent id for the account"""
    provider: str
    subject: str
    display_name: str
    login: Optional[str]
    avatar_url: Optional[str]


class OAuthError(Exception):
    """The provider refused or answered something unexpected. The message is safe to log."""


class OAuthHTTP:
    """The HTTP requests of the flow. `session` is a requests.Session, or the requests module."""

    def __init__(self, session: Any = None, timeout: Tuple[float, float] = (5, 15)):
        self.session = session or requests
        self.timeout = timeout

    def post_form(self, url: str, data: Dict[str, str]) -> Dict:
        """POST a form, expecting a JSON object back"""
        try:
            response = self.session.post(url, data=data, timeout=self.timeout,
                                         headers={"Accept": "application/json", "User-Agent": USER_AGENT})
        except requests.RequestException as e:
            # The form holds the code and the client secret; the exception's text is not needed
            raise OAuthError(f"Could not reach {urlsplit(url).hostname} ({type(e).__name__})") from None
        return _json_object(response, url)

    def get_json(self, url: str, token: str) -> Dict:
        """GET a JSON object with a bearer token"""
        try:
            response = self.session.get(url, timeout=self.timeout, headers={
                "Authorization": f"Bearer {token}", "Accept": "application/json", "User-Agent": USER_AGENT})
        except requests.RequestException as e:
            raise OAuthError(f"Could not reach {urlsplit(url).hostname} ({type(e).__name__})") from None
        return _json_object(response, url)


def _error_code(value: Any) -> str:
    """A provider's error code, such as bad_verification_code, or "unknown" for anything else"""
    return value if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", value) else "unknown"


def _json_object(response: Any, url: str) -> Dict:
    host = urlsplit(url).hostname
    try:
        data = response.json()
    except ValueError:
        data = None
    if not 200 <= response.status_code < 300:
        detail = f": {_error_code(data.get('error'))}" if isinstance(data, dict) and "error" in data else ""
        raise OAuthError(f"{host} answered HTTP {response.status_code}{detail}")
    if not isinstance(data, dict):
        raise OAuthError(f"{host} did not answer with a JSON object")
    return data


def build_providers(github_id: Optional[str], github_secret: Optional[str],
                    google_id: Optional[str], google_secret: Optional[str]) -> Dict[str, Provider]:
    """The providers whose client id and secret are both set, GitHub first"""
    providers: Dict[str, Provider] = {}
    if github_id and github_secret:
        providers["github"] = Provider(
            name="github", client_id=github_id, client_secret=github_secret,
            authorize_url="https://github.com/login/oauth/authorize",
            token_url="https://github.com/login/oauth/access_token",
            userinfo_url="https://api.github.com/user",
            scope="")  # The public profile only
    if google_id and google_secret:
        providers["google"] = Provider(
            name="google", client_id=google_id, client_secret=google_secret,
            authorize_url="https://accounts.google.com/o/oauth2/v2/auth",
            token_url="https://oauth2.googleapis.com/token",
            userinfo_url="https://openidconnect.googleapis.com/v1/userinfo",
            scope="openid profile",
            extra_params={"prompt": "select_account"})  # Let people with several accounts choose
    return providers


def pkce_challenge(verifier: str) -> str:
    """The S256 code challenge of a PKCE verifier: base64url(sha256(verifier)) without padding"""
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")


def new_pkce() -> Tuple[str, str]:
    """A new PKCE verifier (86 characters) and its S256 challenge"""
    verifier = secrets.token_urlsafe(64)
    return verifier, pkce_challenge(verifier)


def authorization_url(provider: Provider, redirect_uri: str, state: str, challenge: str) -> str:
    """Where to send the browser to sign in"""
    params = {"response_type": "code", "client_id": provider.client_id, "redirect_uri": redirect_uri,
              "state": state, "code_challenge": challenge, "code_challenge_method": "S256"}
    if provider.scope:
        params["scope"] = provider.scope
    params.update(provider.extra_params)
    return f"{provider.authorize_url}?{urlencode(params)}"


def exchange_code(http: OAuthHTTP, provider: Provider, code: str, redirect_uri: str, verifier: str) -> str:
    """Trade the code from the callback for an access token"""
    data = http.post_form(provider.token_url, {
        "grant_type": "authorization_code", "code": code, "redirect_uri": redirect_uri,
        "client_id": provider.client_id, "client_secret": provider.client_secret, "code_verifier": verifier})
    # GitHub reports a bad or expired code as HTTP 200 with an "error" key
    if "error" in data:
        raise OAuthError(f"{provider.name} refused the code: {_error_code(data['error'])}")
    token = data.get("access_token")
    if not isinstance(token, str) or not token:
        raise OAuthError(f"{provider.name} answered without an access token")
    return token


def _text(value: Any, limit: int) -> Optional[str]:
    """A non-empty string cut to `limit` characters, else None"""
    if isinstance(value, str) and value.strip():
        return value.strip()[:limit]
    return None


def safe_avatar(url: Any) -> Optional[str]:
    """`url` if it is an https URL on GitHub's or Google's avatar hosts, else None"""
    if not isinstance(url, str) or len(url) > MAX_AVATAR_URL:
        return None
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        return None
    host = (parts.hostname or "").lower()
    if parts.scheme != "https" or parts.username is not None or port not in (None, 443):
        return None
    if host in AVATAR_HOSTS or host.endswith(AVATAR_HOST_SUFFIXES):
        return url
    return None


def fetch_identity(http: OAuthHTTP, provider: Provider, token: str) -> Identity:
    """Read the signed-in user's public profile"""
    user = http.get_json(provider.userinfo_url, token)
    if provider.name == "github":
        user_id = user.get("id")
        if not isinstance(user_id, int) or isinstance(user_id, bool):
            raise OAuthError("github's profile has no numeric id")
        subject = str(user_id)
        login = _text(user.get("login"), MAX_LOGIN)
        display_name = _text(user.get("name"), MAX_DISPLAY_NAME) or (login or "GitHub user")[:MAX_DISPLAY_NAME]
        avatar = user.get("avatar_url")
    else:
        subject = user.get("sub")
        if not isinstance(subject, str) or not 0 < len(subject) <= MAX_SUBJECT:
            raise OAuthError("google's profile has no valid sub")
        login = None
        display_name = _text(user.get("name"), MAX_DISPLAY_NAME) or "Google user"
        avatar = user.get("picture")
    return Identity(provider=provider.name, subject=subject, display_name=display_name, login=login,
                    avatar_url=safe_avatar(avatar))
