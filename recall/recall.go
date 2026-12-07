package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"regexp"
	"strings"
	"sync"
)

const (
	maxQueries      = 20 // Keyword queries accepted in one request
	defaultPerQuery = 25
)

// defaultSearches are the (sort, field) pairs run for every keyword query: a full-text search
// by relevance and a title/abstract search by citations (a full-text search sorted by citations
// mostly returns famous papers that merely mention the terms).
var defaultSearches = [][2]string{{"relevance_score:desc", fieldFullText}, {"cited_by_count:desc", fieldTitleAbstract}}

var sortSyntax = regexp.MustCompile(`^[a-z_]+:(asc|desc)$`)

// Request is the body of POST /recall. It has the arguments of retrieval.recall in Python.
type Request struct {
	Queries       []string    `json:"queries"`
	SemanticQuery string      `json:"semantic_query"`
	FromYear      *int        `json:"from_year"`
	ToYear        *int        `json:"to_year"`
	MinCitations  *int        `json:"min_citations"`
	PerQuery      int         `json:"per_query"`
	Searches      [][2]string `json:"searches"` // (sort, field) pairs; empty for the default
}

// Failure is a search that OpenAlex didn't answer.
type Failure struct {
	Search
	Error string `json:"error"`
}

// Result is the body of a successful answer.
type Result struct {
	Works     []Work    `json:"works"`      // Unique works by RRF score, each with "_rrf"
	Searches  int       `json:"searches"`   // Searches run
	Failed    []Failure `json:"failed"`     // Searches that failed; the others still count
	CacheHits int       `json:"cache_hits"` // Searches answered from memory
}

// ErrAllFailed reports that no search of a request succeeded.
type ErrAllFailed struct{ First string }

func (e ErrAllFailed) Error() string { return "All OpenAlex searches failed: " + e.First }

// Validate checks a request and fills in the defaults.
func (r *Request) Validate() error {
	if len(r.Queries) > maxQueries {
		return fmt.Errorf("at most %d queries", maxQueries)
	}
	if r.PerQuery == 0 {
		r.PerQuery = defaultPerQuery
	}
	if r.PerQuery < 1 || r.PerQuery > keywordMaximum {
		return fmt.Errorf("per_query must be between 1 and %d", keywordMaximum)
	}
	if len(r.Searches) == 0 {
		r.Searches = defaultSearches
	}
	for _, pair := range r.Searches {
		if !sortSyntax.MatchString(pair[0]) {
			return fmt.Errorf("unknown sort %q", pair[0])
		}
		if pair[1] != fieldFullText && pair[1] != fieldTitleAbstract {
			return fmt.Errorf("unknown field %q (use %s or %s)", pair[1], fieldFullText, fieldTitleAbstract)
		}
	}
	return nil
}

// plan lists the searches of a request, in the order their results are fused.
func (r *Request) plan() []Search {
	var searches []Search
	seen := map[string]bool{}
	for _, raw := range r.Queries {
		if seen[raw] { // As in Python: repeated queries run once
			continue
		}
		seen[raw] = true
		query := strings.TrimSpace(raw)
		if query == "" {
			continue
		}
		for _, pair := range r.Searches {
			searches = append(searches, Search{Query: query, Sort: pair[0], Field: pair[1]})
		}
	}
	if query := strings.TrimSpace(r.SemanticQuery); query != "" {
		searches = append(searches, Search{Query: query, Field: fieldSemantic})
	}
	return searches
}

// Recall runs every search of a request at once, at most workers at a time, and merges what
// they return. A search that fails is reported and left out; the request fails only when all of
// them do. Cancelling ctx (the caller hung up, or the deadline passed) abandons the searches
// still running.
func Recall(ctx context.Context, client *Client, r Request, workers int) (*Result, error) {
	searches := r.plan()
	result := &Result{Works: []Work{}, Searches: len(searches), Failed: []Failure{}}
	if len(searches) == 0 {
		return result, nil
	}
	filters := Filters{FromYear: r.FromYear, ToYear: r.ToYear, MinCitations: r.MinCitations, PerQuery: r.PerQuery}

	type outcome struct {
		works  []json.RawMessage
		cached bool
		err    error
	}
	outcomes := make([]outcome, len(searches))
	slots := make(chan struct{}, max(1, min(workers, len(searches))))
	var wg sync.WaitGroup
	for i, search := range searches {
		wg.Add(1)
		go func() {
			defer wg.Done()
			select {
			case slots <- struct{}{}:
				defer func() { <-slots }()
			case <-ctx.Done():
				outcomes[i].err = ctx.Err()
				return
			}
			works, cached, err := client.Works(ctx, search, filters)
			outcomes[i] = outcome{works, cached, err}
		}()
	}
	wg.Wait()
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	var lists [][]json.RawMessage
	for i, o := range outcomes {
		if o.err != nil {
			log.Printf("search %q (%s, %s) failed: %v", searches[i].Query, searches[i].Sort, searches[i].Field, o.err)
			result.Failed = append(result.Failed, Failure{Search: searches[i], Error: o.err.Error()})
			continue
		}
		if o.cached {
			result.CacheHits++
		}
		works := o.works
		if searches[i].Field == fieldSemantic && r.MinCitations != nil && *r.MinCitations != 0 {
			works = citedAtLeast(works, *r.MinCitations) // Semantic search can't filter by citations
		}
		lists = append(lists, works)
	}
	if len(result.Failed) == len(searches) {
		return nil, ErrAllFailed{First: result.Failed[0].Error}
	}
	result.Works = Fuse(lists)
	return result, nil
}

func citedAtLeast(works []json.RawMessage, minimum int) []json.RawMessage {
	kept := make([]json.RawMessage, 0, len(works))
	for _, raw := range works {
		var fields workFields
		if json.Unmarshal(raw, &fields) == nil && fields.CitedByCount != nil && *fields.CitedByCount >= float64(minimum) {
			kept = append(kept, raw)
		}
	}
	return kept
}

// isCancelled reports whether err means the caller gave up, not that something went wrong.
func isCancelled(err error) bool {
	return errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded)
}
