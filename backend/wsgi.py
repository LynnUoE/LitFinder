"""
WSGI entry point for production servers, e.g.:

    gunicorn --chdir backend --threads 16 --timeout 180 --graceful-timeout 30 -b 0.0.0.0:5001 wsgi:app

Use one process (the usage limits are kept in memory) with enough threads: each agent
search, streamed or not, holds one for its whole run.

Validates the configuration, migrates the database and loads the reranker model at startup,
like running api_server.py directly, and refuses to start if that fails.
"""
import logging
import sys

from api_server import app, initialize_app

# gunicorn's exit code for "the app failed to load". On any other code gunicorn boots a new
# worker, forever; on this one it stops, so the container exits and Docker restarts it.
APP_LOAD_ERROR = 4

if not initialize_app():
    logging.getLogger("wsgi").error("LitFinder failed to initialize; see the log above")
    sys.exit(APP_LOAD_ERROR)
