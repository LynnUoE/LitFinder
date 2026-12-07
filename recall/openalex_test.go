package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeOpenAlex answers /works from a function of the request, and records every request.
type fakeOpenAlex struct {
	*httptest.Server
	mu       sync.Mutex
	requests []*http.Request
}

func newFakeOpenAlex(t *testing.T, answer func(n int, r *http.Request, w http.ResponseWriter)) *fakeOpenAlex {
	t.Helper()
	fake := &fakeOpenAlex{}
	fake.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fake.mu.Lock()
		fake.requests = append(fake.requests, r)
		n := len(fake.requests)
		fake.mu.Unlock()
		answer(n, r, w)
	}))
	t.Cleanup(fake.Close)
	return fake
}

func (f *fakeOpenAlex) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.requests)
}

// testClient talks to the fake and records its waits instead of sleeping.
func testClient(baseURL string, cache *Cache) (*Client, *[]time.Duration) {
	client := NewClient(baseURL, "me@example.com", "SECRET-KEY", cache)
	var waits []time.Duration
	var mu sync.Mutex
	client.sleep = func(ctx context.Context, d time.Duration) error {
		mu.Lock()
		defer mu.Unlock()
		waits = append(waits, d)
		return ctx.Err()
	}
	return client, &waits
}

func works(titles ...string) string {
	items := make([]string, len(titles))
	for i, title := range titles {
		items[i] = fmt.Sprintf(`{"id":"https://openalex.org/%s","title":%q,"cited_by_count":%d}`,
			strings.ReplaceAll(title, " ", "-"), title, 10*(i+1))
	}
	return `{"results":[` + strings.Join(items, ",") + `]}`
}

func intp(n int) *int { return &n }

func TestParamsMatchThePythonClient(t *testing.T) {
	client := NewClient("https://api.openalex.org/", "me@example.com", "SECRET-KEY", nil)
	cases := []struct {
		name    string
		search  Search
		filters Filters
		want    url.Values
	}{
		{"full text", Search{"graph neural networks", "relevance_score:desc", fieldFullText}, Filters{PerQuery: 25},
			url.Values{"page": {"1"}, "per-page": {"25"}, "mailto": {"me@example.com"}, "search": {"graph neural networks"},
				"sort": {"relevance_score:desc"}}},
		{"titles and abstracts, with every filter", Search{"a, b|c: d", "cited_by_count:desc", fieldTitleAbstract},
			Filters{FromYear: intp(2020), ToYear: intp(2024), MinCitations: intp(10), PerQuery: 500},
			url.Values{"page": {"1"}, "per-page": {"200"}, "mailto": {"me@example.com"}, "sort": {"cited_by_count:desc"},
				"filter": {"title_and_abstract.search:a b c d,publication_year:2020-2024,cited_by_count:>9"}}},
		{"an open year range", Search{"q", "relevance_score:desc", fieldFullText}, Filters{FromYear: intp(2023), PerQuery: 25},
			url.Values{"page": {"1"}, "per-page": {"25"}, "mailto": {"me@example.com"}, "search": {"q"},
				"sort": {"relevance_score:desc"}, "filter": {"publication_year:2023-"}}},
		// Semantic search takes no sort and no citation filter, and returns 50 results at most
		{"semantic", Search{"what I am looking for", "cited_by_count:desc", fieldSemantic},
			Filters{ToYear: intp(2019), MinCitations: intp(10), PerQuery: 25},
			url.Values{"page": {"1"}, "per-page": {"50"}, "mailto": {"me@example.com"},
				"search.semantic": {"what I am looking for"}, "filter": {"publication_year:-2019"}}},
	}
	for _, c := range cases {
		if got := client.Params(c.search, c.filters); got.Encode() != c.want.Encode() {
			t.Errorf("%s:\n got %s\nwant %s", c.name, got.Encode(), c.want.Encode())
		}
	}
	long := client.Params(Search{Query: strings.Repeat("é", 2500), Field: fieldSemantic}, Filters{PerQuery: 25})
	if got := len([]rune(long.Get("search.semantic"))); got != 2000 {
		t.Errorf("a long semantic query was cut to %d characters, want 2000", got)
	}
}

func TestWorksSendsTheKeyAndRemembersTheAnswer(t *testing.T) {
	fake := newFakeOpenAlex(t, func(_ int, _ *http.Request, w http.ResponseWriter) {
		fmt.Fprint(w, `{"results":[{"id":"W1","title":"One"},null,{},{"id":"W2","title":"Two"}]}`)
	})
	client, _ := testClient(fake.URL, NewCache(time.Minute, 8))
	search, filters := Search{"q", "relevance_score:desc", fieldFullText}, Filters{PerQuery: 25}

	got, cached, err := client.Works(context.Background(), search, filters)
	if err != nil || cached || len(got) != 2 || string(got[1]) != `{"id":"W2","title":"Two"}` {
		t.Fatalf("first call: %s, cached %v, %v", got, cached, err)
	}
	request := fake.requests[0]
	if request.URL.Path != "/works" || request.URL.Query().Get("api_key") != "SECRET-KEY" ||
		request.Header.Get("User-Agent") != "ResearchCollaborationTool (me@example.com)" {
		t.Errorf("unexpected request: %s, User-Agent %q", request.URL, request.Header.Get("User-Agent"))
	}
	again, cached, err := client.Works(context.Background(), search, filters)
	if err != nil || !cached || len(again) != 2 || fake.count() != 1 {
		t.Errorf("second call: cached %v, %v, %d requests to OpenAlex", cached, err, fake.count())
	}
	// Another search is another answer
	if _, cached, _ := client.Works(context.Background(), Search{"other", "relevance_score:desc", fieldFullText}, filters); cached || fake.count() != 2 {
		t.Errorf("a different search was answered from memory")
	}
}

func TestWorksWaitsOutAShortRateLimit(t *testing.T) {
	fake := newFakeOpenAlex(t, func(n int, _ *http.Request, w http.ResponseWriter) {
		if n == 1 {
			w.Header().Set("Retry-After", "1.5")
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		fmt.Fprint(w, works("One"))
	})
	client, waits := testClient(fake.URL, nil)
	got, _, err := client.Works(context.Background(), Search{"q", "", fieldFullText}, Filters{PerQuery: 25})
	if err != nil || len(got) != 1 || len(*waits) != 1 || (*waits)[0] != 1500*time.Millisecond {
		t.Errorf("got %d works, %v, waits %v", len(got), err, *waits)
	}
}

func TestWorksReportsAnExhaustedBudgetAtOnce(t *testing.T) {
	fake := newFakeOpenAlex(t, func(_ int, _ *http.Request, w http.ResponseWriter) {
		w.Header().Set("Retry-After", "18000")
		w.WriteHeader(http.StatusTooManyRequests)
	})
	client, waits := testClient(fake.URL, nil)
	_, _, err := client.Works(context.Background(), Search{"q", "", fieldFullText}, Filters{PerQuery: 25})
	want := "OpenAlex daily request budget exhausted; it resets in 5.0 hours"
	if err == nil || err.Error() != want || fake.count() != 1 || len(*waits) != 0 {
		t.Errorf("got %v after %d requests and waits %v, want %q after one request", err, fake.count(), *waits, want)
	}
}

func TestWorksGivesUpOnARateLimitThatStays(t *testing.T) {
	fake := newFakeOpenAlex(t, func(_ int, _ *http.Request, w http.ResponseWriter) {
		w.WriteHeader(http.StatusTooManyRequests)
	})
	client, waits := testClient(fake.URL, nil)
	_, _, err := client.Works(context.Background(), Search{"q", "", fieldFullText}, Filters{PerQuery: 25})
	if err == nil || err.Error() != "Rate limit exceeded after 3 attempts" || fake.count() != 3 || len(*waits) != 3 {
		t.Errorf("got %v after %d requests, waits %v", err, fake.count(), *waits)
	}
}

func TestWorksErrorsNeverShowTheKey(t *testing.T) {
	bodies := map[string]string{
		"json":  `{"error":"bad","message":"Invalid filter in https://api.openalex.org/works?api_key=SECRET-KEY&x=1 (key SECRET-KEY)"}`,
		"plain": "<html>upstream broke</html>",
	}
	wants := map[string]string{
		"json":  "Invalid filter in https://api.openalex.org/works?api_key=[redacted]&x=1 (key [redacted])",
		"plain": "HTTP 500: <html>upstream broke</html>",
	}
	for name, body := range bodies {
		fake := newFakeOpenAlex(t, func(_ int, _ *http.Request, w http.ResponseWriter) {
			w.WriteHeader(http.StatusInternalServerError)
			fmt.Fprint(w, body)
		})
		client, _ := testClient(fake.URL, NewCache(time.Minute, 8))
		_, _, err := client.Works(context.Background(), Search{"q", "", fieldFullText}, Filters{PerQuery: 25})
		if err == nil || err.Error() != wants[name] || fake.count() != 1 {
			t.Errorf("%s: got %v after %d requests, want %q without a retry", name, err, fake.count(), wants[name])
		}
		// A failure isn't remembered
		if _, cached, _ := client.Works(context.Background(), Search{"q", "", fieldFullText}, Filters{PerQuery: 25}); cached {
			t.Errorf("%s: an error was answered from memory", name)
		}
	}
}

func TestWorksRetriesAConnectionThatFails(t *testing.T) {
	fake := newFakeOpenAlex(t, func(_ int, _ *http.Request, _ http.ResponseWriter) {})
	fake.Close() // Nothing listens there any more
	client, waits := testClient(fake.URL, nil)
	_, _, err := client.Works(context.Background(), Search{"q", "", fieldFullText}, Filters{PerQuery: 25})
	if err == nil || err.Error() != "Request to OpenAlex failed (connection error)" {
		t.Errorf("got %v", err)
	}
	if len(*waits) != 2 || (*waits)[0] != time.Second || (*waits)[1] != 2*time.Second {
		t.Errorf("waits between the 3 attempts: %v, want 1s and 2s", *waits)
	}
}

func TestWorksRejectsAnAnswerThatIsNotJSON(t *testing.T) {
	fake := newFakeOpenAlex(t, func(_ int, _ *http.Request, w http.ResponseWriter) { fmt.Fprint(w, "<html>") })
	client, _ := testClient(fake.URL, nil)
	_, _, err := client.Works(context.Background(), Search{"q", "", fieldFullText}, Filters{PerQuery: 25})
	if err == nil || err.Error() != "Invalid JSON response from API" {
		t.Errorf("got %v", err)
	}
}

func TestCacheForgetsOldAnswersAndMakesRoom(t *testing.T) {
	if NewCache(0, 8) != nil || NewCache(time.Minute, 0) != nil {
		t.Error("a cache without a lifetime or a size should be off")
	}
	var off *Cache
	off.Put("k", nil) // A cache that is off accepts and forgets
	if _, ok := off.Get("k"); ok {
		t.Error("a cache that is off remembered something")
	}

	now := time.Unix(1_700_000_000, 0)
	cache := NewCache(time.Minute, 2)
	cache.now = func() time.Time { return now }
	answer := []json.RawMessage{json.RawMessage(`{"id":"W1"}`)}
	cache.Put("a", answer)
	now = now.Add(20 * time.Second)
	cache.Put("b", answer)
	now = now.Add(20 * time.Second)
	cache.Put("c", answer) // Full: "a" is the closest to expiring, so it goes
	if _, ok := cache.Get("a"); ok {
		t.Error(`"a" should have made room for "c"`)
	}
	if _, ok := cache.Get("b"); !ok {
		t.Error(`"b" was dropped though "a" was older`)
	}
	now = now.Add(45 * time.Second) // "b" is 65 s old, "c" 45 s
	if _, ok := cache.Get("b"); ok {
		t.Error(`"b" outlived its minute`)
	}
	if _, ok := cache.Get("c"); !ok {
		t.Error(`"c" expired early`)
	}
}
