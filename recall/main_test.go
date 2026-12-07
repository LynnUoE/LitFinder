package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func testServer(t *testing.T, openalex *fakeOpenAlex, timeout time.Duration) *httptest.Server {
	t.Helper()
	client, _ := testClient(openalex.URL, NewCache(time.Minute, 16))
	server := httptest.NewServer((&Server{Client: client, Workers: 6, Timeout: timeout}).Handler())
	t.Cleanup(server.Close)
	return server
}

func post(t *testing.T, url, body string) (int, map[string]json.RawMessage) {
	t.Helper()
	response, err := http.Post(url, "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	var decoded map[string]json.RawMessage
	if err := json.NewDecoder(response.Body).Decode(&decoded); err != nil {
		t.Fatalf("status %d with a body that isn't JSON: %v", response.StatusCode, err)
	}
	return response.StatusCode, decoded
}

func TestRecallEndpoint(t *testing.T) {
	openalex := newFakeOpenAlex(t, func(_ int, r *http.Request, w http.ResponseWriter) {
		fmt.Fprint(w, `{"results":[{"id":"https://openalex.org/W1","title":"Alpha","cited_by_count":1000000}]}`)
	})
	server := testServer(t, openalex, time.Minute)
	status, body := post(t, server.URL+"/recall", `{"queries":["alpha"],"semantic_query":"about alpha","from_year":2020,"to_year":null}`)
	if status != http.StatusOK {
		t.Fatalf("status %d: %s", status, body["error"])
	}
	// The work is what OpenAlex sent, byte for byte, plus its score from three result lists
	first := 1.0 / 61 // First place in each of the three result lists
	want := fmt.Sprintf(`[{"id":"https://openalex.org/W1","title":"Alpha","cited_by_count":1000000,"_rrf":%v}]`, first+first+first)
	if string(body["works"]) != want || string(body["searches"]) != "3" || string(body["failed"]) != "[]" {
		t.Errorf("works %s, searches %s, failed %s", body["works"], body["searches"], body["failed"])
	}
	for _, request := range openalex.requests {
		if !strings.Contains(request.URL.Query().Get("filter"), "publication_year:2020-") {
			t.Errorf("a search went out without the year filter: %s", request.URL)
		}
	}
}

func TestRecallEndpointRefusesBadRequests(t *testing.T) {
	openalex := newFakeOpenAlex(t, func(_ int, _ *http.Request, w http.ResponseWriter) { fmt.Fprint(w, works("Alpha")) })
	server := testServer(t, openalex, time.Minute)
	for body, want := range map[string]string{
		`{"queries":`:                       "invalid request: ",
		`{"querys":["a"]}`:                  `unknown field "querys"`,
		`{"queries":"a"}`:                   "invalid request: ",
		`{"queries":["a"],"per_query":999}`: "per_query must be between 1 and 200",
		`{"queries":["` + strings.Repeat("a", 70000) + `"]}`: "request body too large",
	} {
		status, decoded := post(t, server.URL+"/recall", body)
		var message string
		json.Unmarshal(decoded["error"], &message)
		if status != http.StatusBadRequest || !strings.Contains(message, want) {
			t.Errorf("%.40s: status %d, %q; want 400 with %q", body, status, message, want)
		}
	}
	if openalex.count() != 0 {
		t.Errorf("a refused request reached OpenAlex %d times", openalex.count())
	}
	if response, err := http.Get(server.URL + "/recall"); err != nil || response.StatusCode != http.StatusMethodNotAllowed {
		t.Errorf("GET /recall: %v, %v", response.StatusCode, err)
	}
}

func TestRecallEndpointReportsOpenAlexFailuresAndTimeouts(t *testing.T) {
	failing := newFakeOpenAlex(t, func(_ int, _ *http.Request, w http.ResponseWriter) {
		w.WriteHeader(http.StatusBadRequest)
		fmt.Fprint(w, `{"message":"bad search"}`)
	})
	status, body := post(t, testServer(t, failing, time.Minute).URL+"/recall", `{"queries":["a"]}`)
	if status != http.StatusBadGateway || string(body["error"]) != `"All OpenAlex searches failed: bad search"` {
		t.Errorf("every search failed: status %d, %s", status, body["error"])
	}

	slow := newFakeOpenAlex(t, func(_ int, r *http.Request, _ http.ResponseWriter) { <-r.Context().Done() })
	status, body = post(t, testServer(t, slow, 50*time.Millisecond).URL+"/recall", `{"queries":["a"]}`)
	if status != http.StatusGatewayTimeout || string(body["error"]) != `"recall timed out"` {
		t.Errorf("a slow OpenAlex: status %d, %s", status, body["error"])
	}
}

func TestHealthz(t *testing.T) {
	openalex := newFakeOpenAlex(t, func(_ int, _ *http.Request, _ http.ResponseWriter) {})
	response, err := http.Get(testServer(t, openalex, time.Minute).URL + "/healthz")
	if err != nil || response.StatusCode != http.StatusOK || openalex.count() != 0 {
		t.Errorf("healthz: %v, %v, %d requests to OpenAlex", response.StatusCode, err, openalex.count())
	}
	if port(":8090") != ":8090" || port("0.0.0.0:9000") != ":9000" || port("8090") != ":8090" {
		t.Error("port() misreads a listen address")
	}
}
