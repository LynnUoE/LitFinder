// Command recall is LitFinder's recall service: the first stage of pipeline search.
//
// One search request becomes up to 11 OpenAlex searches. The service runs them at once, merges
// their results with reciprocal rank fusion, and returns the unique works in fused order. The
// Python backend then reranks them. It does the work of retrieval.recall in the backend, which
// stays as the fallback, and adds a memory of recent OpenAlex answers.
//
//	POST /recall    {"queries": [...], "semantic_query": "...", "from_year": 2020, ...}
//	GET  /healthz
//
// Settings (environment): RECALL_ADDR (":8090"), RESEARCHER_EMAIL, OPENALEX_API_KEY,
// OPENALEX_BASE_URL, RECALL_WORKERS (6 searches at a time per request), RECALL_TIMEOUT (60s per
// request), RECALL_CACHE_TTL (15m; 0 turns the cache off) and RECALL_CACHE_SIZE (512 answers).
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"
)

const maxBody = 64 << 10 // A request is a few short strings

// Server answers recall requests.
type Server struct {
	Client  *Client
	Workers int
	Timeout time.Duration
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /recall", s.recall)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	return mux
}

func (s *Server) recall(w http.ResponseWriter, r *http.Request) {
	var request Request
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBody))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&request); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request: "+err.Error())
		return
	}
	if err := request.Validate(); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	// The request's context ends when the caller disconnects, which stops the OpenAlex requests
	ctx, cancel := context.WithTimeout(r.Context(), s.Timeout)
	defer cancel()
	start := time.Now()
	result, err := Recall(ctx, s.Client, request, s.Workers)
	var allFailed ErrAllFailed
	switch {
	case err == nil:
		log.Printf("recall: %d searches (%d from memory, %d failed), %d works, %.2fs",
			result.Searches, result.CacheHits, len(result.Failed), len(result.Works), time.Since(start).Seconds())
		writeJSON(w, http.StatusOK, result)
	case errors.As(err, &allFailed):
		writeError(w, http.StatusBadGateway, err.Error())
	case errors.Is(err, context.DeadlineExceeded):
		writeError(w, http.StatusGatewayTimeout, "recall timed out")
	case isCancelled(err):
		log.Printf("recall: caller disconnected after %.2fs", time.Since(start).Seconds())
	default:
		writeError(w, http.StatusInternalServerError, err.Error())
	}
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	body, err := json.Marshal(value)
	if err != nil {
		status, body = http.StatusInternalServerError, []byte(`{"error":"could not encode the answer"}`)
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	w.Write(body)
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}

func env(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

func envInt(name string, fallback int) int {
	if value, err := strconv.Atoi(os.Getenv(name)); err == nil && value > 0 {
		return value
	}
	return fallback
}

func envDuration(name string, fallback time.Duration) time.Duration {
	if value, err := time.ParseDuration(os.Getenv(name)); err == nil && value >= 0 {
		return value
	}
	return fallback
}

func main() {
	healthcheck := flag.Bool("healthcheck", false, "ask the running service whether it is healthy, and exit 0 or 1")
	flag.Parse()
	addr := env("RECALL_ADDR", ":8090")
	if *healthcheck {
		// The image has no shell or curl, so the container's health check is the binary itself
		client := http.Client{Timeout: 3 * time.Second}
		response, err := client.Get("http://127.0.0.1" + port(addr) + "/healthz")
		if err != nil || response.StatusCode != http.StatusOK {
			os.Exit(1)
		}
		return
	}

	cache := NewCache(envDuration("RECALL_CACHE_TTL", 15*time.Minute), envInt("RECALL_CACHE_SIZE", 512))
	server := &Server{
		Client: NewClient(env("OPENALEX_BASE_URL", "https://api.openalex.org"),
			env("RESEARCHER_EMAIL", "research@example.com"), os.Getenv("OPENALEX_API_KEY"), cache),
		Workers: envInt("RECALL_WORKERS", 6),
		Timeout: envDuration("RECALL_TIMEOUT", 60*time.Second),
	}
	httpServer := &http.Server{Addr: addr, Handler: server.Handler(), ReadHeaderTimeout: 5 * time.Second}

	stop, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()
	go func() {
		<-stop.Done()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		httpServer.Shutdown(ctx) // Finish the requests in flight
	}()
	log.Printf("recall service listening on %s (cache: %v)", addr, cache != nil)
	if err := httpServer.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

// port is the ":8090" part of a listen address such as "0.0.0.0:8090".
func port(addr string) string {
	for i := len(addr) - 1; i >= 0; i-- {
		if addr[i] == ':' {
			return addr[i:]
		}
	}
	return ":" + addr
}
