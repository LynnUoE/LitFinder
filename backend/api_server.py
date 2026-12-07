from flask import Flask, Response, request, jsonify, send_from_directory, abort, redirect
from flask_cors import CORS
import logging
import os
import posixpath
import json
import queue
import select
import socket
import threading
from datetime import datetime
from typing import Dict, List, Any, Optional, Tuple
import time

# Import custom modules
from query_processor import create_query_processor
from openalex_client import create_client
from research_analyzer import create_analyzer
from literature_searcher import create_literature_searcher, LiteratureSearcher
from agent import CANCELLED, ResearchAgent
import auth
import library
from database import Database
from health import DatabaseCheck, LLMKeyCheck, create_check_client
from llm import DEFAULT_LLM_MODEL
from oauth import OAuthHTTP, build_providers
from usage_limits import Limit, UsageLimiter
from werkzeug.middleware.proxy_fix import ProxyFix
from werkzeug.exceptions import NotFound

# Load environment variables
from dotenv import load_dotenv
load_dotenv()

# Largest request body the app reads: far more than any of its JSON requests needs
MAX_CONTENT_LENGTH = 2 * 1024 * 1024

# Configuration
class Config:
    """Application configuration"""
    # LLM provider: OpenAI by default, or any OpenAI-compatible API via LLM_BASE_URL
    LLM_API_KEY = os.getenv("LLM_API_KEY") or os.getenv("OPENAI_API_KEY")
    LLM_BASE_URL = os.getenv("LLM_BASE_URL") or None
    LLM_MODEL = os.getenv("LLM_MODEL", DEFAULT_LLM_MODEL)
    # Query analysis for pipeline search only extracts constraints such as a date range; on
    # eval/ gpt-4o-mini matched gpt-4o at about 1/16 of the cost. Other providers keep LLM_MODEL.
    QUERY_LLM_MODEL = os.getenv("QUERY_LLM_MODEL") or (LLM_MODEL if LLM_BASE_URL else "gpt-4o-mini")
    # Agent search: on eval/, gpt-4o-mini matched gpt-4o on relevance (the gap is smaller than
    # the run-to-run noise) and on reason faithfulness, at about 1/11 of the cost
    AGENT_LLM_MODEL = os.getenv("AGENT_LLM_MODEL") or (LLM_MODEL if LLM_BASE_URL else "gpt-4o-mini")
    AGENT_MAX_STEPS = int(os.getenv("AGENT_MAX_STEPS", "6"))  # Max LLM calls per agent search
    # Pipeline search: semantic (semantic search + citation expansion + rerank), multi_query
    # (focused keyword searches + rerank) or single_query (original baseline); see eval/results.md
    RETRIEVAL_STRATEGY = os.getenv("RETRIEVAL_STRATEGY", "semantic")
    # none | embedding[:model] | cross-encoder[:model]; see retrieval.create_reranker
    RERANKER = os.getenv("RERANKER", "cross-encoder")
    # Weight of a citation-count prior in the final score, which keeps foundational papers in
    # the results. Unset: the strategy's default (semantic 0.2, multi_query 0.1)
    RERANK_CITATION_WEIGHT = float(os.environ["RERANK_CITATION_WEIGHT"]) if os.getenv("RERANK_CITATION_WEIGHT") else None
    # How the final order is set: blend (the reranker's score with the citation prior above) or
    # learned (the model in ranker_model.json, trained on eval/'s labels; see eval/ranker.md)
    RANKER = os.getenv("RANKER") or "blend"
    # Address of the recall service (recall/, in Go), e.g. http://recall:8090. It runs the recall
    # searches and remembers recent OpenAlex answers. Unset: this process runs them
    RECALL_SERVICE_URL = os.getenv("RECALL_SERVICE_URL") or None
    # Add papers co-cited by the top candidates (one cheap OpenAlex request per search).
    # Unset: the strategy's default (on for semantic, where it recovers foundational papers)
    CITATION_EXPANSION = (os.environ["CITATION_EXPANSION"].lower() == "true"
                          if os.getenv("CITATION_EXPANSION") else None)
    # multi_query only: also run a semantic search on the whole request
    SEMANTIC_RECALL = os.getenv("SEMANTIC_RECALL", "false").lower() == "true"
    # Rerank the agent's search_papers results with RERANKER (raises nDCG, but the agent then
    # recommends fewer foundational papers; see eval/results.md)
    AGENT_RERANK = os.getenv("AGENT_RERANK", "false").lower() == "true"
    RESEARCHER_EMAIL = os.getenv("RESEARCHER_EMAIL", "research@example.com")
    OPENALEX_API_KEY = os.getenv("OPENALEX_API_KEY")  # Optional
    # The built React app (npm --prefix web run build). Relative paths resolve against this
    # file, so the server can start from any cwd
    STATIC_FOLDER = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                                  os.getenv("STATIC_FOLDER") or "../web/dist"))
    CACHE_DURATION = int(os.getenv("CACHE_DURATION", "24"))  # Hours
    DEBUG = os.getenv("DEBUG", "False").lower() == "true"
    HOST = os.getenv("HOST", "0.0.0.0")
    PORT = int(os.getenv("PORT", "5001"))
    REQUEST_TIMEOUT = int(os.getenv("REQUEST_TIMEOUT", "120"))  # Seconds
    MAX_RESULTS = int(os.getenv("MAX_RESULTS", "20"))
    # Public deployments: per-client hourly and site-wide daily limits on the endpoints that
    # spend OpenAI/OpenAlex credit (see usage_limits.py). Off by default for local use.
    USAGE_LIMITS = os.getenv("USAGE_LIMITS", "false").lower() == "true"
    # "<per client per hour>,<per UTC day>"; the defaults keep OpenAlex within its free $1/day
    LIMIT_SEARCH = Limit.parse(os.getenv("LIMIT_SEARCH"), Limit(20, 300))    # ~$0.0014 each
    LIMIT_AGENT = Limit.parse(os.getenv("LIMIT_AGENT"), Limit(10, 100))      # ~$0.003-0.008 each
    LIMIT_ANALYZE = Limit.parse(os.getenv("LIMIT_ANALYZE"), Limit(10, 50))   # one LLM_MODEL call each
    LIMIT_DETAILS = Limit.parse(os.getenv("LIMIT_DETAILS"), Limit(60, 1000)) # ~$0.0001 each
    # Behind exactly one reverse proxy (Caddy in deploy/): take the client IP from X-Forwarded-For.
    # Never enable it when clients can reach the app directly, or they can fake their IP.
    TRUST_PROXY = os.getenv("TRUST_PROXY", "false").lower() == "true"
    # Origins allowed to call the API from a browser; empty = same origin only (the bundled frontend)
    CORS_ORIGINS = [o.strip() for o in os.getenv("CORS_ORIGINS", "*").split(",") if o.strip()]
    # /api/health_check asks the LLM provider whether it accepts the key (free, at most every 5 minutes)
    # and answers 503 if it doesn't. Turn off where the key is a placeholder, e.g. CI's image smoke test.
    LLM_HEALTH_CHECK = os.getenv("LLM_HEALTH_CHECK", "true").lower() == "true"
    # PostgreSQL, e.g. postgresql://user:password@host:5432/name (docker compose sets it). Unset:
    # the app keeps no data. The app brings the schema up to date when it starts.
    DATABASE_URL = os.getenv("DATABASE_URL") or None
    # Sign-in (optional; see the README's Accounts section). It is on with a database, a SECRET_KEY
    # and at least one OAuth app. SECRET_KEY signs the session cookie: 32+ random characters.
    SECRET_KEY = os.getenv("SECRET_KEY") or None
    # The address people open the app at: scheme://host[:port], no path. OAuth callbacks go to
    # {PUBLIC_URL}/api/auth/<provider>/callback, and signed-in writes must come from this origin.
    # On https the session cookie is Secure and named __Host-litfinder_session.
    PUBLIC_URL = os.getenv("PUBLIC_URL") or "http://localhost:5001"
    # A GitHub OAuth App and a Google OAuth client ("Web application"). Not the MCP tools' GITHUB_TOKEN.
    GITHUB_OAUTH_CLIENT_ID = os.getenv("GITHUB_OAUTH_CLIENT_ID") or None
    GITHUB_OAUTH_CLIENT_SECRET = os.getenv("GITHUB_OAUTH_CLIENT_SECRET") or None
    GOOGLE_OAUTH_CLIENT_ID = os.getenv("GOOGLE_OAUTH_CLIENT_ID") or None
    GOOGLE_OAUTH_CLIENT_SECRET = os.getenv("GOOGLE_OAUTH_CLIENT_SECRET") or None

    @classmethod
    def validate(cls):
        """Validate required configuration"""
        if not cls.LLM_API_KEY:
            raise ValueError("OPENAI_API_KEY (or LLM_API_KEY) is required")
        auth.validate_accounts_config(cls)

# Initialize Flask application. Our own routes serve the frontend, so there is no static route.
app = Flask(__name__, static_folder=None)
if Config.CORS_ORIGINS:
    # Never with credentials, so other sites can't read /api/me (and its CSRF token) as the user
    CORS(app, origins=Config.CORS_ORIGINS)
if Config.TRUST_PROXY:
    app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1)
# Without SECRET_KEY the session is read-only (Flask's NullSession), and sign-in stays off
app.config.update(SECRET_KEY=Config.SECRET_KEY, MAX_CONTENT_LENGTH=MAX_CONTENT_LENGTH,
                  **auth.cookie_settings(Config.PUBLIC_URL))

# Endpoint -> usage-limit bucket; endpoints not listed are free (static files, health check,
# and the accounts and library endpoints, which spend no API credit)
LIMITED_ENDPOINTS = {
    'search_literature': 'search',
    'advanced_search': 'search',
    'interdisciplinary_search': 'search',
    'process_query': 'search',
    'agent_search': 'agent',
    'agent_search_stream': 'agent',
    'analyze_publication': 'analyze',
    'get_publication_details': 'details',
}
usage_limiter: Optional[UsageLimiter] = UsageLimiter(
    {'search': Config.LIMIT_SEARCH, 'agent': Config.LIMIT_AGENT,
     'analyze': Config.LIMIT_ANALYZE, 'details': Config.LIMIT_DETAILS},
    labels={'search': 'searches', 'agent': 'agent searches',
            'analyze': 'paper analyses', 'details': 'paper lookups'},
) if Config.USAGE_LIMITS else None


llm_key_check: Optional[LLMKeyCheck] = LLMKeyCheck(
    lambda: create_check_client(Config.LLM_API_KEY, Config.LLM_BASE_URL)
) if Config.LLM_HEALTH_CHECK and Config.LLM_API_KEY else None

# The database, if one is configured. Creating it doesn't connect; initialize_app migrates it.
db: Optional[Database] = Database(Config.DATABASE_URL) if Config.DATABASE_URL else None
db_check: Optional[DatabaseCheck] = DatabaseCheck(db.ping, redact=db.redact) if db else None

# Accounts: sign-in with GitHub or Google (/api/me, /api/auth/*; see auth.py), and a signed-in
# user's saved papers, collections, history and agent answers (see library.py)
app.extensions["litfinder_accounts"] = auth.AccountsState(
    db=db,
    providers=build_providers(Config.GITHUB_OAUTH_CLIENT_ID, Config.GITHUB_OAUTH_CLIENT_SECRET,
                              Config.GOOGLE_OAUTH_CLIENT_ID, Config.GOOGLE_OAUTH_CLIENT_SECRET),
    public_url=Config.PUBLIC_URL,
    http=OAuthHTTP())
app.register_blueprint(auth.bp)
app.register_blueprint(library.bp)


@app.before_request
def reject_large_bodies():
    """
    413 before a view reads a body over MAX_CONTENT_LENGTH (some views would turn it into a 500).
    A chunked body has no Content-Length, so it is read here, at most MAX_CONTENT_LENGTH bytes of
    it, and kept for the view; one that reaches the limit counts as too large.
    """
    if request.content_length is not None:
        if request.content_length > MAX_CONTENT_LENGTH:
            abort(413)
    elif 'chunked' in request.headers.get('Transfer-Encoding', '').lower():
        if len(request.get_data(cache=True)) >= MAX_CONTENT_LENGTH:
            abort(413)


@app.after_request
def no_store_api(response):
    """API answers are per user (and /api/me carries the CSRF token), so no cache keeps them"""
    if request.path.startswith('/api/'):
        response.headers.setdefault('Cache-Control', 'no-store')
    return response


@app.before_request
def enforce_usage_limits():
    """Answer 429 with a Retry-After header once a client or the whole site hits a limit"""
    bucket = LIMITED_ENDPOINTS.get(request.endpoint)
    if usage_limiter is None or bucket is None:
        return None
    blocked = usage_limiter.check(bucket, request.remote_addr or 'unknown')
    if blocked is None:
        return None
    logger.warning(f"Usage limit hit: {bucket} from {request.remote_addr}")
    response = jsonify({'status': 'error', 'message': blocked.message, 'code': 'rate_limited',
                        'retry_after': blocked.retry_after})
    response.status_code = 429
    response.headers['Retry-After'] = str(blocked.retry_after)
    return response

# Configure logging
logging.basicConfig(
    level=logging.INFO if Config.DEBUG else logging.WARNING,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s'
)
logger = logging.getLogger('api_server')
# The dev server logs each request's URL: never the code or state of a sign-in callback
logging.getLogger('werkzeug').addFilter(auth.RedactOAuthParams())

# Initialize literature searcher (main component that orchestrates the others)
literature_searcher: Optional[LiteratureSearcher] = None

def get_literature_searcher() -> LiteratureSearcher:
    """Get or initialize the literature searcher singleton"""
    global literature_searcher
    if literature_searcher is None:
        literature_searcher = create_literature_searcher(
            Config.LLM_API_KEY,
            Config.RESEARCHER_EMAIL,
            Config.OPENALEX_API_KEY,
            llm_model=Config.LLM_MODEL,
            llm_base_url=Config.LLM_BASE_URL,
            query_llm_model=Config.QUERY_LLM_MODEL,
            retrieval_strategy=Config.RETRIEVAL_STRATEGY,
            reranker=Config.RERANKER,
            citation_weight=Config.RERANK_CITATION_WEIGHT,
            citation_expansion=Config.CITATION_EXPANSION,
            semantic_recall=Config.SEMANTIC_RECALL,
            ranker=Config.RANKER,
            recall_service_url=Config.RECALL_SERVICE_URL
        )
    return literature_searcher

research_agent: Optional[ResearchAgent] = None

def get_research_agent() -> ResearchAgent:
    """Get or initialize the research agent singleton (shares the searcher's clients)"""
    global research_agent
    if research_agent is None:
        searcher = get_literature_searcher()
        research_agent = ResearchAgent(
            llm_client=searcher.query_processor.client,
            model=Config.AGENT_LLM_MODEL,
            openalex_client=searcher.openalex_client,
            format_paper=searcher.format_publication,
            max_steps=Config.AGENT_MAX_STEPS,
            reranker=searcher.reranker if Config.AGENT_RERANK else None
        )
    return research_agent

def result_response(result: Dict):
    """Return a searcher result as JSON, with an HTTP status code that reflects failures"""
    status_code = result.pop('http_status', 500)
    if result.get('status') == 'success':
        return jsonify(result)
    return jsonify(result), status_code

# Request tracking for analytics and debugging
request_stats = {
    'total_requests': 0,
    'successful_requests': 0,
    'failed_requests': 0,
    # Agent streams the client left (Cancel, another page, a closed tab) before the answer
    'cancelled_requests': 0,
    'average_response_time': 0
}
# The agent routes update request_stats from several threads (a stream's worker thread among them)
stats_lock = threading.Lock()

# Agent streams send a comment after this many seconds without an event, so proxies and
# browsers keep the connection open while an LLM call runs
STREAM_HEARTBEAT_SECONDS = 15
# Agent searches running at once, streamed or not. Each holds a gunicorn thread (16 in the
# Dockerfile), so the rest stay free for pages, other API calls and the health check.
MAX_CONCURRENT_AGENT_RUNS = 6
agent_slots = threading.BoundedSemaphore(MAX_CONCURRENT_AGENT_RUNS)
# Longest agent search query, the same limit as the web app's search box
MAX_AGENT_QUERY_CHARS = 1000
# The last event of an agent stream that failed unexpectedly; the exception text goes to the log only
AGENT_STREAM_ERROR = {'status': 'error', 'message': 'The agent stopped unexpectedly. Please try again.'}


def count_result(success: bool, elapsed: float, cancelled: bool = False) -> None:
    """Record a finished agent search in request_stats (a cancelled one is not a failure)"""
    with stats_lock:
        key = 'cancelled_requests' if cancelled else 'successful_requests' if success else 'failed_requests'
        request_stats[key] += 1
        total = max(request_stats['total_requests'], 1)
        request_stats['average_response_time'] = (
            (request_stats['average_response_time'] * (total - 1) + elapsed) / total)


def client_gone(sock: Any) -> bool:
    """
    Whether the client has closed the connection `sock`, checked without blocking: the socket
    is readable and a peek finds the end of the stream, or the peer reset it.

    Call it only once the request body has been read, so that bytes waiting on the socket mean
    the client sent more (it is still there). No socket, or one that can't be peeked at (an
    ssl.SSLSocket refuses MSG_PEEK), also counts as still there.
    """
    if sock is None:
        return False
    try:
        if hasattr(select, 'poll'):  # poll(), unlike select(), takes any file descriptor number
            poller = select.poll()
            poller.register(sock, select.POLLIN)
            readable = bool(poller.poll(0))
        else:
            readable = bool(select.select([sock], [], [], 0)[0])
        # MSG_DONTWAIT keeps the peek from blocking on a blocking socket (gunicorn's are), should
        # another reader take the bytes between the poll and the peek
        return readable and sock.recv(1, socket.MSG_PEEK | getattr(socket, 'MSG_DONTWAIT', 0)) == b''
    except (BlockingIOError, TimeoutError, ValueError, TypeError):
        return False  # Nothing to read after all, or a socket that poll() or MSG_PEEK can't take
    except OSError:
        return True  # Reset by the peer, or the like


def busy_response():
    """503 when every agent slot is taken; the client may try again shortly"""
    with stats_lock:
        request_stats['failed_requests'] += 1
    response = jsonify({
        'status': 'error',
        'code': 'busy',
        'retry_after': 30,
        'message': 'Too many agent searches are running right now. Please try again in a minute.'
    })
    response.status_code = 503
    response.headers['Retry-After'] = '30'
    return response


def parse_agent_request(data: Any) -> Tuple[Optional[str], Optional[int], Optional[Any]]:
    """
    Validate an agent search request body (shared by the JSON and the streaming endpoint).
    Returns (query, max_steps, None), or (None, None, error_response) for a 400.
    """
    def invalid(message: str):
        with stats_lock:
            request_stats['failed_requests'] += 1
        return None, None, (jsonify({'status': 'error', 'message': message}), 400)

    query = data.get('query') if isinstance(data, dict) else None
    if query is None or (isinstance(query, str) and not query.strip()):
        return invalid('Missing query parameter')
    # Every LLM step resends the query, so its length bounds what one counted search can cost
    if not isinstance(query, str) or len(query) > MAX_AGENT_QUERY_CHARS:
        return invalid(f'query must be text of at most {MAX_AGENT_QUERY_CHARS} characters')
    options = data.get('options') or {}
    if not isinstance(options, dict):
        return invalid('options must be an object')
    max_steps = options.get('max_steps')
    if max_steps is not None and (not isinstance(max_steps, int) or isinstance(max_steps, bool)):
        return invalid('options.max_steps must be an integer')
    return query, max_steps, None


def log_agent_result(query: Any, result: Dict) -> None:
    if result['status'] == 'success':
        agent = result['agent']
        logger.info(
            f"Agent search successful: '{str(query)[:50]}...' - {len(result['results'])} results, "
            f"{agent['usage']['llm_calls']} LLM calls, {len(agent['trace'])} tool calls"
        )
    else:
        logger.error(f"Agent search failed: '{str(query)[:50]}...' - {result.get('message')}")

# Sent with the React app's HTML shell. Scripts come only from this origin; styles and fonts also
# from the Font Awesome and Google Fonts CDNs; images also from GitHub's and Google's avatar hosts.
CONTENT_SECURITY_POLICY = (
    "default-src 'self'; script-src 'self'; "
    "style-src 'self' https://cdnjs.cloudflare.com https://fonts.googleapis.com; "
    "font-src 'self' https://cdnjs.cloudflare.com https://fonts.gstatic.com; "
    "img-src 'self' data: https://avatars.githubusercontent.com https://*.googleusercontent.com; "
    "connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")

# The old multi-page app's URLs and the routes that replaced them
LEGACY_PAGES = {'/index.html': '/', '/result.html': '/results',
                '/publication.html': '/paper', '/saved.html': '/saved'}


# Frontend routes
@app.route('/index.html')
@app.route('/result.html')
@app.route('/publication.html')
@app.route('/saved.html')
def legacy_page():
    """Redirect the multi-page app's URLs, so old links and bookmarks keep working"""
    query = request.query_string.decode('utf-8', 'replace')
    target = LEGACY_PAGES[request.path]
    # The targets are fixed paths, so this can't redirect to another site
    return redirect(f'{target}?{query}' if query else target, code=301)

@app.route('/')
def index():
    """Serve the React app's HTML shell"""
    return spa_shell()

@app.route('/<path:path>')
def static_files(path):
    """Serve the built frontend's files, and the HTML shell for client-side routes"""
    if path == 'api' or path.startswith('api/'):
        abort(404)  # Unknown API paths (and GETs of POST-only ones) get JSON, never the page
    # Vite puts a content hash in every file name under assets/, so they never change.
    # send_from_directory resolves '.', '..' and a trailing slash, so judge the file it opens:
    # /assets/../index.html is index.html, not a hashed asset
    immutable = posixpath.normpath(path).startswith('assets/')
    try:
        response = send_from_directory(Config.STATIC_FOLDER, path,
                                       max_age=31536000 if immutable else None)
    except NotFound:
        if immutable or '.' in path.rsplit('/', 1)[-1]:
            raise  # A missing file is a real 404
        return spa_shell()  # A client-side route such as /results or /paper
    if response.mimetype == 'text/html':
        # index.html under another spelling, such as /index.html/: it gets the shell's headers,
        # so no URL serves the app without its CSP
        return with_shell_headers(response)
    if immutable:
        response.cache_control.immutable = True
    return response

def spa_shell():
    """index.html, revalidated on every load so a new deploy's asset names are picked up"""
    try:
        response = send_from_directory(Config.STATIC_FOLDER, 'index.html')
    except NotFound:
        return Response("The frontend isn't built. Run: npm --prefix web ci && npm --prefix web run build "
                        "(or use the dev server at http://localhost:5173).\n", status=503, mimetype='text/plain')
    return with_shell_headers(response)

def with_shell_headers(response):
    response.cache_control.no_cache = True
    response.headers['Content-Security-Policy'] = CONTENT_SECURITY_POLICY
    return response

@app.route('/api/health_check')
def health_check():
    """
    Health check endpoint for monitoring: 503 when the LLM provider rejects the API key or the
    database (if one is configured) doesn't answer
    """
    llm = llm_key_check.status() if llm_key_check else {'status': 'not_checked'}
    database = db_check.status() if db_check else {'status': 'not_configured'}
    healthy = llm['status'] != 'invalid_key' and database['status'] != 'error'
    return jsonify({
        'status': 'healthy' if healthy else 'unhealthy',
        'timestamp': datetime.now().isoformat(),
        'version': '1.0.0',
        'checks': {'llm': llm, 'db': database},
        'stats': request_stats,
        'usage': usage_limiter.usage() if usage_limiter else None
    }), 200 if healthy else 503

@app.route('/api/search', methods=['POST'])
def search_literature():
    """
    Natural language literature search endpoint
    
    Expects JSON with:
    - query: Natural language query describing research interests
    - options: Optional parameters for search customization
    """
    start_time = time.time()
    request_stats['total_requests'] += 1
    
    try:
        # Get request data
        data = request.json
        if not data or 'query' not in data:
            request_stats['failed_requests'] += 1
            return jsonify({
                'status': 'error',
                'message': 'Missing query parameter'
            }), 400
        
        query = data['query']
        options = data.get('options', {})
        
        # Extract search parameters
        max_results = min(options.get('max_results', Config.MAX_RESULTS), 50)  # Limit to 50 max
        from_year = options.get('from_year')
        to_year = options.get('to_year')
        min_citations = options.get('min_citations')
        publication_types = options.get('publication_types')
        open_access_only = options.get('open_access_only', False)
        # Set analyze_results to False by default
        analyze_results = options.get('analyze_results', False)
        
        # Create request timeout context
        def timeout_handler():
            abort(408, description="Request timeout")
        
        # Set timeout
        # Note: In production, you'd implement this differently as Flask doesn't have native request timeouts
        # This is a placeholder for the actual implementation
        
        # Perform literature search
        searcher = get_literature_searcher()
        result = searcher.search(
            query=query,
            max_results=max_results,
            from_year=from_year,
            to_year=to_year,
            min_citations=min_citations,
            publication_types=publication_types,
            open_access_only=open_access_only,
            analyze_results=analyze_results
        )
        
        # Log results
        if result['status'] == 'success':
            logger.info(
                f"Search successful: '{query[:50]}...' - Found {len(result.get('results', []))} results"
            )
            request_stats['successful_requests'] += 1
        else:
            logger.error(f"Search failed: '{query[:50]}...' - {result.get('message', 'Unknown error')}")
            request_stats['failed_requests'] += 1
        
        # Update average response time
        elapsed_time = time.time() - start_time
        request_stats['average_response_time'] = (
            (request_stats['average_response_time'] * (request_stats['total_requests'] - 1) + elapsed_time) / 
            request_stats['total_requests']
        )
        
        # Add response time to result
        result['response_time'] = elapsed_time

        # A signed-in user's search goes into their history. Best-effort: it never raises, and
        # the response is the same either way.
        if result['status'] == 'success':
            library.record_search('search', query, options, len(result.get('results', [])))
        
        return result_response(result)
        
    except Exception as e:
        logger.exception(f"Error processing search request: {str(e)}")
        request_stats['failed_requests'] += 1
        return jsonify({
            'status': 'error',
            'message': f'An error occurred while processing your request: {str(e)}'
        }), 500

@app.route('/api/advanced-search', methods=['POST'])
def advanced_search():
    """
    Advanced search endpoint with explicit parameters
    
    Expects JSON with:
    - research_areas: List of research areas or fields
    - specific_topics: Optional list of specific research topics
    - methodologies: Optional list of methodologies or techniques
    - options: Optional parameters for search customization
    """
    start_time = time.time()
    request_stats['total_requests'] += 1
    
    try:
        # Get request data
        data = request.json
        if not data or 'research_areas' not in data:
            request_stats['failed_requests'] += 1
            return jsonify({
                'status': 'error',
                'message': 'Missing research_areas parameter'
            }), 400
        
        research_areas = data['research_areas']
        specific_topics = data.get('specific_topics', [])
        methodologies = data.get('methodologies', [])
        options = data.get('options', {})
        
        # Extract search parameters
        max_results = min(options.get('max_results', Config.MAX_RESULTS), 50)
        from_year = options.get('from_year')
        to_year = options.get('to_year')
        # Set analyze_results to False by default
        analyze_results = options.get('analyze_results', False)
        
        # Perform advanced search
        searcher = get_literature_searcher()
        result = searcher.advanced_search(
            research_areas=research_areas,
            specific_topics=specific_topics,
            methodologies=methodologies,
            max_results=max_results,
            from_year=from_year,
            to_year=to_year,
            analyze_results=analyze_results
        )
        
        # Log results
        if result['status'] == 'success':
            logger.info(
                f"Advanced search successful: '{', '.join(research_areas[:3])}...' - Found {len(result.get('results', []))} results"
            )
            request_stats['successful_requests'] += 1
        else:
            logger.error(f"Advanced search failed: '{', '.join(research_areas[:3])}...' - {result.get('message', 'Unknown error')}")
            request_stats['failed_requests'] += 1
        
        # Update average response time
        elapsed_time = time.time() - start_time
        request_stats['average_response_time'] = (
            (request_stats['average_response_time'] * (request_stats['total_requests'] - 1) + elapsed_time) / 
            request_stats['total_requests']
        )
        
        # Add response time to result
        result['response_time'] = elapsed_time
        
        return result_response(result)
        
    except Exception as e:
        logger.exception(f"Error processing advanced search request: {str(e)}")
        request_stats['failed_requests'] += 1
        return jsonify({
            'status': 'error',
            'message': f'An error occurred while processing your request: {str(e)}'
        }), 500

@app.route('/api/interdisciplinary-search', methods=['POST'])
def interdisciplinary_search():
    """
    Specialized search for interdisciplinary research
    
    Expects JSON with:
    - primary_discipline: Main research discipline
    - secondary_disciplines: List of related disciplines to find intersections with
    - options: Optional parameters for search customization
    """
    start_time = time.time()
    request_stats['total_requests'] += 1
    
    try:
        # Get request data
        data = request.json
        if not data or 'primary_discipline' not in data or 'secondary_disciplines' not in data:
            request_stats['failed_requests'] += 1
            return jsonify({
                'status': 'error',
                'message': 'Missing required parameters (primary_discipline and/or secondary_disciplines)'
            }), 400
        
        primary_discipline = data['primary_discipline']
        secondary_disciplines = data['secondary_disciplines']
        options = data.get('options', {})
        
        # Extract search parameters
        max_results = min(options.get('max_results', Config.MAX_RESULTS), 50)
        from_year = options.get('from_year')
        recent_years = options.get('recent_years', 5)
        # Set analyze_results to False by default
        analyze_results = options.get('analyze_results', False)
        
        # Perform interdisciplinary search
        searcher = get_literature_searcher()
        result = searcher.interdisciplinary_search(
            primary_discipline=primary_discipline,
            secondary_disciplines=secondary_disciplines,
            max_results=max_results,
            from_year=from_year,
            recent_years=recent_years,
            analyze_results=analyze_results
        )
        
        # Log results
        if result['status'] == 'success':
            logger.info(
                f"Interdisciplinary search successful: '{primary_discipline} + {len(secondary_disciplines)} others' - Found {len(result.get('results', []))} results"
            )
            request_stats['successful_requests'] += 1
        else:
            logger.error(f"Interdisciplinary search failed: '{primary_discipline}' - {result.get('message', 'Unknown error')}")
            request_stats['failed_requests'] += 1
        
        # Update average response time
        elapsed_time = time.time() - start_time
        request_stats['average_response_time'] = (
            (request_stats['average_response_time'] * (request_stats['total_requests'] - 1) + elapsed_time) / 
            request_stats['total_requests']
        )
        
        # Add response time to result
        result['response_time'] = elapsed_time
        
        return result_response(result)
        
    except Exception as e:
        logger.exception(f"Error processing interdisciplinary search request: {str(e)}")
        request_stats['failed_requests'] += 1
        return jsonify({
            'status': 'error',
            'message': f'An error occurred while processing your request: {str(e)}'
        }), 500

@app.route('/api/publication/<path:publication_id>', methods=['GET'])
def get_publication_details(publication_id):
    """
    Get detailed information about a specific publication
    
    Args:
        publication_id: Publication identifier (can include full DOI URL)
    """
    start_time = time.time()
    request_stats['total_requests'] += 1
    
    try:
        # Validate publication ID
        if not publication_id:
            request_stats['failed_requests'] += 1
            return jsonify({
                'status': 'error',
                'message': 'Missing publication ID'
            }), 400
        
        logger.info(f"Publication detail request for: {publication_id}")
        
        # Get publication details
        searcher = get_literature_searcher()
        result = searcher.get_publication_details(publication_id)
        
        # Log results
        if result['status'] == 'success':
            logger.info(f"Publication details successful: '{publication_id}'")
            request_stats['successful_requests'] += 1
        else:
            logger.error(f"Publication details failed: '{publication_id}' - {result.get('message', 'Unknown error')}")
            request_stats['failed_requests'] += 1
        
        # Update average response time
        elapsed_time = time.time() - start_time
        request_stats['average_response_time'] = (
            (request_stats['average_response_time'] * (request_stats['total_requests'] - 1) + elapsed_time) / 
            request_stats['total_requests']
        )
        
        # Add response time to result
        result['response_time'] = elapsed_time
        
        return result_response(result)
        
    except Exception as e:
        logger.exception(f"Error getting publication details: {str(e)}")
        request_stats['failed_requests'] += 1
        return jsonify({
            'status': 'error',
            'message': f'An error occurred while retrieving publication details: {str(e)}',
            'publication_id': publication_id
        }), 500

@app.route('/api/publication/<path:publication_id>/analyze', methods=['GET'])
def analyze_publication(publication_id):
    """
    Analyze a specific publication in detail
    
    Args:
        publication_id: Publication identifier
    """
    start_time = time.time()
    request_stats['total_requests'] += 1
    
    try:
        # Validate publication ID
        if not publication_id:
            request_stats['failed_requests'] += 1
            return jsonify({
                'status': 'error',
                'message': 'Missing publication ID'
            }), 400
        
        # Get query context from request if available
        query_context = request.args.get('query_context')
        if query_context:
            try:
                query_context = json.loads(query_context)
            except:
                query_context = None
        
        # Analyze publication
        searcher = get_literature_searcher()
        result = searcher.analyze_single_publication(publication_id, query_context)
        
        # Log results
        if result['status'] == 'success':
            logger.info(f"Publication analysis successful: '{publication_id}'")
            request_stats['successful_requests'] += 1
        else:
            logger.error(f"Publication analysis failed: '{publication_id}' - {result.get('message', 'Unknown error')}")
            request_stats['failed_requests'] += 1
        
        # Update average response time
        elapsed_time = time.time() - start_time
        request_stats['average_response_time'] = (
            (request_stats['average_response_time'] * (request_stats['total_requests'] - 1) + elapsed_time) / 
            request_stats['total_requests']
        )
        
        # Add response time to result
        result['response_time'] = elapsed_time
        
        return result_response(result)
        
    except Exception as e:
        logger.exception(f"Error analyzing publication: {str(e)}")
        request_stats['failed_requests'] += 1
        return jsonify({
            'status': 'error',
            'message': f'An error occurred while analyzing the publication: {str(e)}',
            'publication_id': publication_id
        }), 500

@app.route('/api/agent-search', methods=['POST'])
def agent_search():
    """
    Agentic literature search: the LLM chooses which search tools to call
    
    Expects JSON with:
    - query: Natural language query describing research interests (at most 1000 characters)
    - options.max_steps: Optional cap on LLM calls (2-10)
    """
    start_time = time.time()
    with stats_lock:
        request_stats['total_requests'] += 1
    query, max_steps, error = parse_agent_request(request.get_json(silent=True))
    if error:
        return error

    slots = agent_slots
    if not slots.acquire(blocking=False):
        return busy_response()
    try:
        result = get_research_agent().run(query, max_steps=max_steps)
        log_agent_result(query, result)
        elapsed_time = time.time() - start_time
        count_result(result['status'] == 'success', elapsed_time)
        result['response_time'] = elapsed_time
        return result_response(result)

    except Exception as e:
        logger.exception(f"Error processing agent search request: {str(e)}")
        count_result(False, time.time() - start_time)
        return jsonify({
            'status': 'error',
            'message': f'An error occurred while processing your request: {str(e)}'
        }), 500
    finally:
        slots.release()

@app.route('/api/agent-search/stream', methods=['POST'])
def agent_search_stream():
    """
    Agent search that streams its steps as Server-Sent Events

    Takes the same JSON as /api/agent-search. Before the stream starts, errors are JSON (400,
    429, 503 busy). The stream sends run_started, step_started, llm_finished, tool_started and
    tool_finished events as the agent works, and ends with a result event carrying the body
    /api/agent-search would return (or an error event if the run failed unexpectedly). For a
    signed-in user a successful run is saved first, and the result's run_id is its id (else null).
    When the client goes away, the agent stops before its next LLM call.
    """
    start_time = time.time()
    with stats_lock:
        request_stats['total_requests'] += 1
    query, max_steps, error = parse_agent_request(request.get_json(silent=True))
    if error:
        return error
    try:
        agent = get_research_agent()  # Before taking a slot, so a failure here can't leak one
        # The worker thread can't read the session, so it gets the session's account (from the
        # signed cookie alone, without a query; record_agent_run checks it against the database)
        # and the database now
        account = auth.session_account()
        database = auth.accounts().db if account is not None else None
    except Exception:
        count_result(False, time.time() - start_time)
        raise  # The generic JSON 500
    slots = agent_slots  # Release the semaphore we acquired, even if a test replaces the global
    if not slots.acquire(blocking=False):
        return busy_response()
    events: queue.Queue = queue.Queue()
    stop = threading.Event()
    # The client's connection, which gunicorn and the Werkzeug dev server put in the environ.
    # get_json has read the whole body, so client_gone can tell a closed connection from more data.
    connection = request.environ.get('gunicorn.socket', request.environ.get('werkzeug.socket'))

    def should_stop() -> bool:
        # The agent checks this before each LLM call, the only point where stopping saves money.
        # It looks at the connection itself rather than waiting for a write to fail: the first
        # write after a disconnect usually succeeds, so that alone lets one more LLM call start.
        # Peeking from the agent's thread while the request thread writes is safe (the OS
        # handles each direction of a socket separately).
        return stop.is_set() or client_gone(connection)

    def work():
        # Runs on its own thread, outside the request context: it uses only what it captured
        try:
            result = agent.run(query, max_steps=max_steps, on_event=lambda name, data: events.put((name, data)),
                               should_stop=should_stop)
            # The client left: what visitors do every day, so neither an error in the log (with
            # their query) nor a failure in the stats
            cancelled = result['status'] != 'success' and result.get('message') == CANCELLED
            if cancelled:
                logger.info("Agent search cancelled: the client went away")
            else:
                log_agent_result(query, result)
            result.pop('http_status', None)
            result['response_time'] = time.time() - start_time
            run_id = None
            if result['status'] == 'success' and database is not None:
                # Saved before the result event goes out, so the client can use its run_id at once.
                # A failure is logged and gives run_id None: the answer is delivered either way.
                run_id = library.record_agent_run(database, account, query, result)
            result['run_id'] = run_id
            count_result(result['status'] == 'success', result['response_time'], cancelled=cancelled)
            events.put(('result', result))
        except Exception:
            logger.exception("Agent stream failed")
            count_result(False, time.time() - start_time)
            events.put(('error', AGENT_STREAM_ERROR))
        finally:
            slots.release()
            events.put(None)

    try:
        threading.Thread(target=work, name='agent-stream', daemon=True).start()
    except BaseException:
        slots.release()
        count_result(False, time.time() - start_time)
        raise

    def stream():
        try:
            yield ': stream opened\n\n'  # Sends the headers to the client at once
            while True:
                try:
                    item = events.get(timeout=STREAM_HEARTBEAT_SECONDS)
                except queue.Empty:
                    yield ': ping\n\n'
                    continue
                if item is None:
                    return
                name, payload = item
                try:
                    # ASCII-only JSON always encodes, even when upstream data holds a lone surrogate
                    data = json.dumps(payload, default=str)
                except Exception:
                    # result or error must still be the last event
                    logger.exception(f"Could not serialise the agent stream's {name} event")
                    yield f"event: error\ndata: {json.dumps(AGENT_STREAM_ERROR)}\n\n"
                    return
                yield f"event: {name}\ndata: {data}\n\n"
        finally:
            # The run finished, or a write to the client failed (the server then closes the
            # generator): either way the agent stops before its next LLM call. This is how a
            # disconnect is noticed when should_stop can't check the connection (e.g. TLS).
            stop.set()

    return Response(stream(), mimetype='text/event-stream',
                    headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'})

@app.route('/api/process-query', methods=['POST'])
def process_query():
    """
    Process a research query without performing a search
    
    Expects JSON with:
    - query: Natural language query to process
    """
    start_time = time.time()
    request_stats['total_requests'] += 1
    
    try:
        # Get request data
        data = request.json
        if not data or 'query' not in data:
            request_stats['failed_requests'] += 1
            return jsonify({
                'status': 'error',
                'message': 'Missing query parameter'
            }), 400
        
        query = data['query']
        
        # Process query
        searcher = get_literature_searcher()
        structured_query = searcher.query_processor.process_query(query)
        
        if structured_query.get('error'):
            logger.error(f"Query processing failed: '{query[:50]}...' - {structured_query['error']}")
            request_stats['failed_requests'] += 1
            return jsonify({
                'status': 'error',
                'message': f"Query processing failed: {structured_query['error']}",
                'original_query': query
            }), 502
        
        # Log results
        logger.info(f"Query processing successful: '{query[:50]}...'")
        request_stats['successful_requests'] += 1
        
        # Update average response time
        elapsed_time = time.time() - start_time
        request_stats['average_response_time'] = (
            (request_stats['average_response_time'] * (request_stats['total_requests'] - 1) + elapsed_time) / 
            request_stats['total_requests']
        )
        
        return jsonify({
            'status': 'success',
            'original_query': query,
            'structured_query': structured_query,
            'response_time': elapsed_time
        })
        
    except Exception as e:
        logger.exception(f"Error processing query: {str(e)}")
        request_stats['failed_requests'] += 1
        return jsonify({
            'status': 'error',
            'message': f'An error occurred while processing your query: {str(e)}'
        }), 500

# Error handlers
@app.errorhandler(401)
def unauthorized(error):
    """Handle 401 errors"""
    return jsonify({
        'status': 'error',
        'code': 'unauthenticated',
        'message': 'Sign in to continue'
    }), 401

@app.errorhandler(403)
def forbidden(error):
    """Handle 403 errors"""
    return jsonify({
        'status': 'error',
        'code': 'forbidden',
        'message': 'Forbidden'
    }), 403

@app.errorhandler(413)
def request_too_large(error):
    """Handle 413 errors: a request body over MAX_CONTENT_LENGTH"""
    return jsonify({
        'status': 'error',
        'code': 'too_large',
        'message': f'The request body is too large (at most {MAX_CONTENT_LENGTH // (1024 * 1024)} MB)'
    }), 413

@app.errorhandler(404)
def not_found(error):
    """Handle 404 errors"""
    return jsonify({
        'status': 'error',
        'message': 'Resource not found'
    }), 404

@app.errorhandler(405)
def method_not_allowed(error):
    """Handle 405 errors, keeping the Allow header that lists the valid methods"""
    response = jsonify({
        'status': 'error',
        'message': 'Method not allowed'
    })
    response.status_code = 405
    if getattr(error, 'valid_methods', None):
        response.headers['Allow'] = ', '.join(sorted(error.valid_methods))
    return response

@app.errorhandler(408)
def request_timeout(error):
    """Handle 408 errors"""
    return jsonify({
        'status': 'error',
        'message': 'Request timeout'
    }), 408

@app.errorhandler(500)
def server_error(error):
    """Handle 500 errors"""
    return jsonify({
        'status': 'error',
        'message': 'Internal server error'
    }), 500

# Application initialization
def initialize_app():
    """Initialize the application"""
    try:
        # Validate configuration
        Config.validate()

        # Apply new database migrations. Several processes starting at once take turns (an
        # advisory lock in migrations/env.py), and a failed migration rolls back and stops startup.
        if db is not None:
            revision = db.upgrade_schema()
            logger.info(f"Database schema is at revision {revision}")

        # The API works without the frontend build, so only warn
        if not os.path.isfile(os.path.join(Config.STATIC_FOLDER, 'index.html')):
            logger.warning(f"No frontend build in {Config.STATIC_FOLDER}: run npm --prefix web ci && "
                           "npm --prefix web run build, or use the Vite dev server (and remove an old "
                           "STATIC_FOLDER=../frontend line from backend/.env)")

        # Initialize literature searcher (this will initialize all other components)
        searcher = get_literature_searcher()

        # Load the reranker model now, so the first search isn't slow and a bad RERANKER fails
        # at startup. In debug mode only the reloader's child process serves requests.
        if searcher.reranker is not None and (not Config.DEBUG or os.environ.get("WERKZEUG_RUN_MAIN") == "true"):
            logger.info(f"Loading reranker {searcher.reranker.name}")
            searcher.reranker.score("warm up", ["warm up"])
        if searcher.ranker is not None:
            logger.info(f"Final order set by the learned ranker ({searcher.ranker.name})")

        logger.info("Application initialized successfully")
        return True
    except Exception as e:
        # A database error can quote the database URL; never log its password
        message = db.redact(str(e)) if db else str(e)
        logger.error(f"Error initializing application: {message}")
        return False

# Main entry point
if __name__ == '__main__':
    if initialize_app():
        logger.info(f"Starting server on {Config.HOST}:{Config.PORT} (Debug: {Config.DEBUG})")
        app.run(debug=Config.DEBUG, host=Config.HOST, port=Config.PORT)
    else:
        logger.error("Failed to initialize application. Exiting.")