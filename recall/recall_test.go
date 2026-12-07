package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// searchOf names the search a request to the fake OpenAlex is for.
func searchOf(r *http.Request) string {
	q := r.URL.Query()
	switch {
	case q.Get("search.semantic") != "":
		return "semantic " + q.Get("search.semantic")
	case q.Get("search") != "":
		return "fulltext " + q.Get("search")
	default:
		return "title_abstract " + q.Get("filter")
	}
}

func ids(t *testing.T, list []Work) []string {
	t.Helper()
	out := make([]string, len(list))
	for i, work := range list {
		var fields struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(work.Raw, &fields); err != nil {
			t.Fatal(err)
		}
		out[i] = fields.ID[len("https://openalex.org/"):]
	}
	return out
}

func TestRecallRunsEverySearchAndFusesTheResults(t *testing.T) {
	answers := map[string]string{
		"fulltext graph networks":                                 works("Alpha", "Beta"),
		"title_abstract title_and_abstract.search:graph networks": works("Beta", "Gamma"),
		"fulltext molecules":                                      works("Delta"),
		"title_abstract title_and_abstract.search:molecules":      works("BETA!"),
		"semantic graph neural networks for molecules":            works("Epsilon", "Alpha"),
	}
	fake := newFakeOpenAlex(t, func(_ int, r *http.Request, w http.ResponseWriter) {
		answer, ok := answers[searchOf(r)]
		if !ok {
			t.Errorf("unexpected search %q", searchOf(r))
		}
		fmt.Fprint(w, answer)
	})
	client, _ := testClient(fake.URL, NewCache(time.Minute, 16))
	// A repeated query runs once and an empty one not at all
	request := Request{Queries: []string{"graph networks", "molecules", "graph networks", "  "},
		SemanticQuery: " graph neural networks for molecules "}
	if err := request.Validate(); err != nil {
		t.Fatal(err)
	}
	result, err := Recall(context.Background(), client, request, 6)
	if err != nil {
		t.Fatal(err)
	}
	if result.Searches != 5 || fake.count() != 5 || len(result.Failed) != 0 || result.CacheHits != 0 {
		t.Errorf("%d searches, %d requests, %d failed, %d from memory", result.Searches, fake.count(), len(result.Failed), result.CacheHits)
	}
	// Beta: ranks 2, 1 and 1 (as "BETA!"); Alpha: ranks 1 and 2; then the papers found once, by rank
	want := []string{"Beta", "Alpha", "Delta", "Epsilon", "Gamma"}
	if got := ids(t, result.Works); fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("fused order %v, want %v", got, want)
	}
	second, first := 1.0/62, 1.0/61 // Variables, so the sum is float64 arithmetic like the service's
	if beta := result.Works[0].RRF; beta != second+first+first {
		t.Errorf("Beta's score is %v, want %v", beta, second+first+first)
	}

	again, err := Recall(context.Background(), client, request, 6)
	if err != nil || again.CacheHits != 5 || fake.count() != 5 || fmt.Sprint(ids(t, again.Works)) != fmt.Sprint(want) {
		t.Errorf("the same request again: %v, %d from memory, %d requests to OpenAlex", err, again.CacheHits, fake.count())
	}
}

func TestRecallWithNothingToSearch(t *testing.T) {
	client, _ := testClient("http://127.0.0.1:9", nil)
	result, err := Recall(context.Background(), client, Request{Queries: []string{"", " "}, PerQuery: 25}, 6)
	if err != nil || result.Searches != 0 || len(result.Works) != 0 {
		t.Errorf("got %+v, %v", result, err)
	}
	body, _ := json.Marshal(result)
	if string(body) != `{"works":[],"searches":0,"failed":[],"cache_hits":0}` {
		t.Errorf("an empty answer is %s", body)
	}
}

func TestRecallRunsItsSearchesAtTheSameTime(t *testing.T) {
	const searches = 5
	var waiting sync.WaitGroup
	waiting.Add(searches)
	release := make(chan struct{})
	fake := newFakeOpenAlex(t, func(_ int, r *http.Request, w http.ResponseWriter) {
		waiting.Done() // Every search is in flight before any is answered
		<-release
		fmt.Fprint(w, works(searchOf(r)))
	})
	go func() { waiting.Wait(); close(release) }()

	client, _ := testClient(fake.URL, nil)
	request := Request{Queries: []string{"a", "b"}, SemanticQuery: "c", PerQuery: 25, Searches: defaultSearches}
	done := make(chan error, 1)
	go func() {
		_, err := Recall(context.Background(), client, request, searches)
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Error(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the searches ran one after another: the fake was still waiting for all five")
	}
}

func TestRecallKeepsToItsWorkerLimit(t *testing.T) {
	var inFlight, most atomic.Int32
	fake := newFakeOpenAlex(t, func(_ int, r *http.Request, w http.ResponseWriter) {
		now := inFlight.Add(1)
		for {
			seen := most.Load()
			if now <= seen || most.CompareAndSwap(seen, now) {
				break
			}
		}
		time.Sleep(20 * time.Millisecond)
		inFlight.Add(-1)
		fmt.Fprint(w, works(searchOf(r)))
	})
	client, _ := testClient(fake.URL, nil)
	request := Request{Queries: []string{"a", "b", "c", "d"}, PerQuery: 25, Searches: defaultSearches}
	if _, err := Recall(context.Background(), client, request, 2); err != nil {
		t.Fatal(err)
	}
	if fake.count() != 8 || most.Load() != 2 {
		t.Errorf("%d searches with at most %d at a time, want 8 with at most 2", fake.count(), most.Load())
	}
}

func TestRecallCarriesOnWhenSomeSearchesFail(t *testing.T) {
	fake := newFakeOpenAlex(t, func(_ int, r *http.Request, w http.ResponseWriter) {
		if searchOf(r) == "fulltext broken" {
			w.WriteHeader(http.StatusBadRequest)
			fmt.Fprint(w, `{"message":"bad search"}`)
			return
		}
		fmt.Fprint(w, works("Alpha"))
	})
	client, _ := testClient(fake.URL, nil)
	request := Request{Queries: []string{"broken"}, PerQuery: 25, Searches: defaultSearches}
	result, err := Recall(context.Background(), client, request, 6)
	if err != nil || len(result.Works) != 1 || len(result.Failed) != 1 {
		t.Fatalf("got %+v, %v", result, err)
	}
	failed := result.Failed[0]
	if failed.Query != "broken" || failed.Field != fieldFullText || failed.Error != "bad search" {
		t.Errorf("the failure is reported as %+v", failed)
	}
}

func TestRecallFailsWhenEverySearchFails(t *testing.T) {
	fake := newFakeOpenAlex(t, func(_ int, _ *http.Request, w http.ResponseWriter) {
		w.Header().Set("Retry-After", "7200")
		w.WriteHeader(http.StatusTooManyRequests)
	})
	client, _ := testClient(fake.URL, nil)
	_, err := Recall(context.Background(), client, Request{Queries: []string{"a"}, PerQuery: 25, Searches: defaultSearches}, 6)
	var allFailed ErrAllFailed
	want := "All OpenAlex searches failed: OpenAlex daily request budget exhausted; it resets in 2.0 hours"
	if !errors.As(err, &allFailed) || err.Error() != want {
		t.Errorf("got %v, want %q", err, want)
	}
}

func TestRecallFiltersSemanticResultsByCitations(t *testing.T) {
	fake := newFakeOpenAlex(t, func(_ int, r *http.Request, w http.ResponseWriter) {
		if r.URL.Query().Get("search.semantic") != "" && r.URL.Query().Get("filter") != "" {
			t.Errorf("semantic search got the filter %q", r.URL.Query().Get("filter"))
		}
		fmt.Fprint(w, works("Ten", "Twenty", "Thirty")) // Cited 10, 20 and 30 times
	})
	client, _ := testClient(fake.URL, nil)
	result, err := Recall(context.Background(), client, Request{SemanticQuery: "q", MinCitations: intp(20), PerQuery: 25}, 6)
	if err != nil || fmt.Sprint(ids(t, result.Works)) != "[Twenty Thirty]" {
		t.Errorf("got %v, %v", ids(t, result.Works), err)
	}
}

func TestRecallStopsWhenTheCallerGivesUp(t *testing.T) {
	arrived := make(chan struct{}, 4)
	abandoned := make(chan struct{}, 4)
	fake := newFakeOpenAlex(t, func(_ int, r *http.Request, _ http.ResponseWriter) {
		arrived <- struct{}{}
		<-r.Context().Done() // The service hangs up on OpenAlex when its own caller hangs up
		abandoned <- struct{}{}
	})
	client, _ := testClient(fake.URL, nil)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, err := Recall(ctx, client, Request{Queries: []string{"a"}, PerQuery: 25, Searches: defaultSearches}, 6)
		done <- err
	}()
	<-arrived
	<-arrived
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Errorf("got %v, want context.Canceled", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Recall kept waiting after its caller gave up")
	}
	for range 2 {
		select {
		case <-abandoned:
		case <-time.After(5 * time.Second):
			t.Fatal("a request to OpenAlex was left running")
		}
	}
}

func TestValidate(t *testing.T) {
	ok := Request{Queries: []string{"a"}}
	if err := ok.Validate(); err != nil || ok.PerQuery != 25 || len(ok.Searches) != 2 {
		t.Errorf("defaults: %+v, %v", ok, err)
	}
	bad := map[string]Request{
		"at most 20 queries":                                        {Queries: make([]string, 21)},
		"per_query must be between 1 and 200":                       {PerQuery: 201},
		`unknown sort "cited_by_count"`:                             {Searches: [][2]string{{"cited_by_count", fieldFullText}}},
		`unknown field "semantic" (use fulltext or title_abstract)`: {Searches: [][2]string{{"relevance_score:desc", fieldSemantic}}},
	}
	for want, request := range bad {
		if err := request.Validate(); err == nil || err.Error() != want {
			t.Errorf("got %v, want %q", err, want)
		}
	}
}
