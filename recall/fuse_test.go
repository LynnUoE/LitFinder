package main

import (
	"encoding/json"
	"math"
	"os"
	"testing"
)

type parity struct {
	Titles []struct{ Title, Key string } `json:"titles"`
	Fuse   struct {
		Lists    [][]json.RawMessage `json:"lists"`
		Expected []struct {
			ID  string  `json:"id"`
			RRF float64 `json:"_rrf"`
		} `json:"expected"`
	} `json:"fuse"`
}

func loadParity(t *testing.T) parity {
	t.Helper()
	data, err := os.ReadFile("testdata/parity.json")
	if err != nil {
		t.Fatal(err)
	}
	var p parity
	if err := json.Unmarshal(data, &p); err != nil {
		t.Fatal(err)
	}
	if len(p.Titles) < 300 || len(p.Fuse.Expected) == 0 {
		t.Fatalf("parity.json looks incomplete: %d titles, %d fused works", len(p.Titles), len(p.Fuse.Expected))
	}
	return p
}

func TestTitleKeyMatchesPython(t *testing.T) {
	for _, c := range loadParity(t).Titles {
		if got := TitleKey(c.Title); got != c.Key {
			t.Errorf("TitleKey(%q) = %q, Python gives %q", c.Title, got, c.Key)
		}
	}
}

func TestFuseMatchesPython(t *testing.T) {
	p := loadParity(t)
	works := Fuse(p.Fuse.Lists)
	if len(works) != len(p.Fuse.Expected) {
		t.Fatalf("fused %d works, Python fuses %d", len(works), len(p.Fuse.Expected))
	}
	for i, want := range p.Fuse.Expected {
		var got struct {
			ID string `json:"id"`
		}
		json.Unmarshal(works[i].Raw, &got)
		if got.ID != want.ID || math.Abs(works[i].RRF-want.RRF) > 1e-15 {
			t.Errorf("place %d: %s with score %v, Python has %s with %v", i+1, got.ID, works[i].RRF, want.ID, want.RRF)
		}
	}
}

func TestFuseKeepsFirstSeenOrderForEqualScores(t *testing.T) {
	lists := [][]json.RawMessage{
		{json.RawMessage(`{"id":"a","title":"Alpha"}`)},
		{json.RawMessage(`{"id":"b","title":"Beta"}`)},
		{json.RawMessage(`{"id":"c","title":"Gamma"}`)},
	}
	works := Fuse(lists)
	if len(works) != 3 || string(works[0].Raw) != string(lists[0][0]) || string(works[2].Raw) != string(lists[2][0]) {
		t.Errorf("equal scores changed order: %+v", works)
	}
}

func TestWorkKeepsOpenAlexBytes(t *testing.T) {
	cases := []struct{ raw, want string }{
		// A decoded and re-encoded number would come back as 1e+06, a float in Python
		{`{"id":"W1","cited_by_count":1000000,"nested":{"a":[1,2.50]}}`, `{"id":"W1","cited_by_count":1000000,"nested":{"a":[1,2.50]},"_rrf":0.25}`},
		{` {"title":"é"} `, `{"title":"é","_rrf":0.25}`},
		{`{}`, `{"_rrf":0.25}`},
	}
	for _, c := range cases {
		got, err := json.Marshal(Work{Raw: json.RawMessage(c.raw), RRF: 0.25})
		if err != nil || string(got) != c.want {
			t.Errorf("Marshal(%s) = %s, %v; want %s", c.raw, got, err, c.want)
		}
	}
	if _, err := json.Marshal(Work{Raw: json.RawMessage(`[1]`)}); err == nil {
		t.Error("a work that isn't an object was encoded")
	}
}
