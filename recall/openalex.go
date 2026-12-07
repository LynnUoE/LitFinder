package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Search fields: how one recall search reaches OpenAlex.
const (
	fieldFullText      = "fulltext"       // OpenAlex's default keyword search
	fieldTitleAbstract = "title_abstract" // Keyword match on titles and abstracts only
	fieldSemantic      = "semantic"       // Embedding search on the whole request
)

const (
	semanticResults = 50   // OpenAlex's maximum for semantic search
	semanticChars   = 2000 // Longer input is truncated by OpenAlex
	keywordMaximum  = 200  // OpenAlex's maximum page size
)

// A Search is one request to OpenAlex's works endpoint.
type Search struct {
	Query string `json:"query"`
	Sort  string `json:"sort,omitempty"`
	Field string `json:"field"`
}

// Filters apply to every search of a recall request. A nil pointer means "no limit".
type Filters struct {
	FromYear     *int
	ToYear       *int
	MinCitations *int
	PerQuery     int
}

// Client talks to the OpenAlex API. It makes the same requests as OpenAlexClient.search_works in
// the Python backend, retries the same way, and remembers answers for a while: OpenAlex bills
// every search against a daily budget, and repeated searches are common.
type Client struct {
	BaseURL      string
	Email        string // Sent as mailto, as OpenAlex asks of regular users
	APIKey       string // Optional
	HTTP         *http.Client
	MaxRetries   int
	RetryDelay   time.Duration
	MaxRetryWait time.Duration // Longest Retry-After worth waiting for
	Cache        *Cache        // Optional

	sleep func(ctx context.Context, d time.Duration) error // Replaced in tests
}

// NewClient returns a client with the Python client's timeouts and retry settings.
func NewClient(baseURL, email, apiKey string, cache *Cache) *Client {
	transport := &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		DialContext:           (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
		TLSHandshakeTimeout:   5 * time.Second,
		ResponseHeaderTimeout: 30 * time.Second,
		MaxIdleConnsPerHost:   16,
	}
	return &Client{
		BaseURL:      strings.TrimRight(baseURL, "/"),
		Email:        email,
		APIKey:       apiKey,
		HTTP:         &http.Client{Transport: transport, Timeout: 40 * time.Second},
		MaxRetries:   3,
		RetryDelay:   time.Second,
		MaxRetryWait: 30 * time.Second,
		Cache:        cache,
		sleep:        sleepContext,
	}
}

func sleepContext(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

var filterSyntax = regexp.MustCompile(`[,|:]`) // A filter value can't contain these

// Params are the query parameters of one search, without the API key.
func (c *Client) Params(s Search, f Filters) url.Values {
	semantic := s.Field == fieldSemantic
	perPage := min(f.PerQuery, keywordMaximum)
	if semantic {
		perPage = semanticResults
	}
	values := url.Values{"page": {"1"}, "per-page": {strconv.Itoa(perPage)}, "mailto": {c.Email}}

	var filters []string
	switch s.Field {
	case fieldSemantic:
		if query := []rune(s.Query); len(query) > semanticChars {
			values.Set("search.semantic", string(query[:semanticChars]))
		} else {
			values.Set("search.semantic", s.Query)
		}
	case fieldTitleAbstract:
		words := strings.Fields(filterSyntax.ReplaceAllString(s.Query, " "))
		filters = append(filters, "title_and_abstract.search:"+strings.Join(words, " "))
	default:
		values.Set("search", s.Query)
	}
	if f.FromYear != nil || f.ToYear != nil {
		filters = append(filters, "publication_year:"+year(f.FromYear)+"-"+year(f.ToYear))
	}
	if f.MinCitations != nil && !semantic {
		// OpenAlex reads cited_by_count:N as "exactly N"; we want "at least N"
		filters = append(filters, "cited_by_count:>"+strconv.Itoa(*f.MinCitations-1))
	}
	if len(filters) > 0 {
		values.Set("filter", strings.Join(filters, ","))
	}
	if s.Sort != "" && !semantic {
		values.Set("sort", s.Sort)
	}
	return values
}

func year(y *int) string {
	if y == nil || *y == 0 {
		return ""
	}
	return strconv.Itoa(*y)
}

// Works runs one search and returns the works of its first page, and whether the answer came
// from the cache. The error text never holds the API key.
func (c *Client) Works(ctx context.Context, s Search, f Filters) ([]json.RawMessage, bool, error) {
	values := c.Params(s, f)
	key := values.Encode()
	if works, ok := c.Cache.Get(key); ok {
		return works, true, nil
	}
	works, err := c.fetch(ctx, values)
	if err != nil {
		return nil, false, err
	}
	c.Cache.Put(key, works)
	return works, false, nil
}

func (c *Client) fetch(ctx context.Context, values url.Values) ([]json.RawMessage, error) {
	if c.APIKey != "" {
		values = cloneValues(values)
		values.Set("api_key", c.APIKey)
	}
	target := c.BaseURL + "/works?" + values.Encode()

	for attempt := 1; attempt <= c.MaxRetries; attempt++ {
		status, header, body, err := c.get(ctx, target)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			if attempt == c.MaxRetries {
				// The error can hold the request URL with the API key, so only its kind is reported
				return nil, fmt.Errorf("Request to OpenAlex failed (%s)", kind(err))
			}
			if err := c.sleep(ctx, c.RetryDelay*time.Duration(attempt)); err != nil {
				return nil, err
			}
			continue
		}
		if status == http.StatusOK {
			var page struct {
				Results []json.RawMessage `json:"results"`
			}
			if json.Unmarshal(body, &page) != nil {
				return nil, errors.New("Invalid JSON response from API")
			}
			works := page.Results[:0]
			for _, raw := range page.Results {
				if text := strings.TrimSpace(string(raw)); text != "null" && text != "{}" {
					works = append(works, raw)
				}
			}
			return works, nil
		}
		if status != http.StatusTooManyRequests {
			return nil, errors.New(c.redact(apiMessage(status, body)))
		}
		wait := 2 * c.RetryDelay
		if seconds, err := strconv.ParseFloat(header.Get("Retry-After"), 64); err == nil {
			wait = time.Duration(seconds * float64(time.Second))
		}
		if wait > c.MaxRetryWait {
			// OpenAlex's daily budget ran out; Retry-After is the time until it resets
			return nil, fmt.Errorf("OpenAlex daily request budget exhausted; it resets in %.1f hours", wait.Hours())
		}
		if err := c.sleep(ctx, wait); err != nil {
			return nil, err
		}
	}
	return nil, fmt.Errorf("Rate limit exceeded after %d attempts", c.MaxRetries)
}

func (c *Client) get(ctx context.Context, target string) (int, http.Header, []byte, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return 0, nil, nil, err
	}
	request.Header.Set("User-Agent", "ResearchCollaborationTool ("+c.Email+")")
	request.Header.Set("Accept", "application/json")
	response, err := c.HTTP.Do(request)
	if err != nil {
		return 0, nil, nil, err
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, 64<<20))
	if err != nil {
		return 0, nil, nil, err
	}
	return response.StatusCode, response.Header, body, nil
}

// apiMessage is OpenAlex's own error message, or the start of the body when there is none
// (error bodies are not always JSON).
func apiMessage(status int, body []byte) string {
	var data struct {
		Message string `json:"message"`
	}
	if json.Unmarshal(body, &data) == nil && data.Message != "" {
		return data.Message
	}
	text := []rune(string(body))
	if len(text) > 200 {
		text = text[:200]
	}
	return fmt.Sprintf("HTTP %d: %s", status, string(text))
}

var apiKeyParam = regexp.MustCompile(`(api_key=)[^&\s)'"]+`)

func (c *Client) redact(text string) string {
	text = apiKeyParam.ReplaceAllString(text, "${1}[redacted]")
	if c.APIKey != "" {
		text = strings.ReplaceAll(text, c.APIKey, "[redacted]")
	}
	return text
}

func kind(err error) string {
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return "timeout"
	}
	return "connection error"
}

func cloneValues(values url.Values) url.Values {
	clone := make(url.Values, len(values)+1)
	for k, v := range values {
		clone[k] = append([]string(nil), v...)
	}
	return clone
}

// Cache remembers the works of recent searches. A nil *Cache remembers nothing.
type Cache struct {
	ttl     time.Duration
	max     int
	now     func() time.Time
	mu      sync.Mutex
	entries map[string]cacheEntry
}

type cacheEntry struct {
	works   []json.RawMessage
	expires time.Time
}

// NewCache returns a cache that keeps up to max answers for ttl each, or nil when either is zero.
func NewCache(ttl time.Duration, max int) *Cache {
	if ttl <= 0 || max <= 0 {
		return nil
	}
	return &Cache{ttl: ttl, max: max, now: time.Now, entries: map[string]cacheEntry{}}
}

func (c *Cache) Get(key string) ([]json.RawMessage, bool) {
	if c == nil {
		return nil, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	entry, ok := c.entries[key]
	if !ok || !c.now().Before(entry.expires) {
		delete(c.entries, key)
		return nil, false
	}
	return entry.works, true
}

func (c *Cache) Put(key string, works []json.RawMessage) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, replacing := c.entries[key]; !replacing && len(c.entries) >= c.max {
		// Make room: drop what has expired, or else the answer closest to expiring
		now, oldest := c.now(), ""
		for k, entry := range c.entries {
			if !now.Before(entry.expires) {
				delete(c.entries, k)
			} else if oldest == "" || entry.expires.Before(c.entries[oldest].expires) {
				oldest = k
			}
		}
		if len(c.entries) >= c.max {
			delete(c.entries, oldest)
		}
	}
	c.entries[key] = cacheEntry{works: works, expires: c.now().Add(c.ttl)}
}
